package dev.tanner.osmat.security

import android.content.Context
import android.content.pm.PackageManager
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant
import java.util.concurrent.atomic.AtomicLong

/**
 * Coexistence & push deduplication guard between legacy `dev.tanner.hermesmobile`
 * and `dev.tanner.osmat` while both APKs are installed side-by-side.
 *
 * Author: Tanner
 */
class NotificationOwnerHandoff {
    fun shouldSuppressDuplicatePush(hermesInstalled: Boolean, handoffCompleted: Boolean): Boolean =
        Companion.shouldSuppressDuplicatePush(hermesInstalled, handoffCompleted)

    companion object {
        const val LEGACY_PACKAGE = "dev.tanner.hermesmobile"
        const val OSMAT_PACKAGE = "dev.tanner.osmat"

        fun shouldSuppressDuplicatePush(hermesInstalled: Boolean, handoffCompleted: Boolean): Boolean =
            hermesInstalled && !handoffCompleted

        @Volatile private var cachedHermesInstalled: Boolean? = null
        @Volatile private var cachedHermesCheckedAtMs: Long = 0L

        fun isLegacyHermesInstalled(context: Context): Boolean {
            val now = System.currentTimeMillis()
            cachedHermesInstalled?.takeIf { now - cachedHermesCheckedAtMs < 30_000L }?.let { return it }
            val installed = try {
                context.packageManager.getPackageInfo(LEGACY_PACKAGE, 0)
                true
            } catch (_: PackageManager.NameNotFoundException) {
                false
            }
            cachedHermesInstalled = installed
            cachedHermesCheckedAtMs = now
            return installed
        }
    }
}

/**
 * Pure structured session storage, SessionTreeEntry JSON projection, boundary-safe truncation,
 * branching, Markdown export, and bounded memory mutation helpers for [SecureConfigStore].
 *
 * Author: Tanner
 */
internal object SessionStoreSupport {

    const val MAX_SESSIONS = 50
    const val MAX_STRUCTURED_MESSAGES_PER_SESSION = 160

    private val entrySeq = AtomicLong(1L)
    private val json = Json { ignoreUnknownKeys = true }
    private val PLACEHOLDER_TITLES = setOf("New Session", "新建对话", "Untitled", "Mobile Session")
    private val WHITESPACE_REGEX = Regex("\\s+")

    fun retainSessions(
        records: List<SecureConfigStore.StoredSessionRecord>,
        maxSessions: Int = MAX_SESSIONS,
    ): List<SecureConfigStore.StoredSessionRecord> {
        val pinned = records.filter { it.pinned }.sortedByDescending { it.updatedAt }
        val remainingSlots = maxOf(0, maxSessions - pinned.size)
        if (remainingSlots == 0) return pinned
        val unpinnedActive = records.filter { !it.pinned && !it.archived }.sortedByDescending { it.updatedAt }
        val unpinnedArchived = records.filter { !it.pinned && it.archived }.sortedByDescending { it.updatedAt }
        val retainedUnpinned = (unpinnedActive + unpinnedArchived).take(remainingSlots)
        return pinned + retainedUnpinned
    }

    internal fun deriveLastPreview(record: SecureConfigStore.StoredSessionRecord): String {
        for (i in record.messages.lastIndex downTo 0) {
            val msg = record.messages[i]
            if ((msg.role == "assistant" || msg.role == "user") && msg.content.isNotEmpty()) {
                val collapsed = msg.content.replace(WHITESPACE_REGEX, " ").trim()
                if (collapsed.isNotEmpty()) return collapsed.take(140)
            }
        }
        return ""
    }

    fun isPlaceholderTitle(title: String) = title.isBlank() || title in PLACEHOLDER_TITLES

    fun isToolRole(role: String): Boolean = role == "tool" || role == "tool_result"

    fun resolveHarnessMode(raw: String): String = when (raw.trim().lowercase()) {
        "omo-guarded" -> "omo-guarded"
        "omo-dag" -> "omo-dag"
        else -> "pi-sovereign"
    }

    fun normalizeNewMessages(
        sessionId: String,
        newMessages: List<SecureConfigStore.StoredSessionMessage>,
    ): List<SecureConfigStore.StoredSessionMessage> = newMessages.map { msg ->
        if (msg.entryId.isNotBlank()) msg
        else msg.copy(entryId = "${sessionId}_m_${msg.timestampMs}_${entrySeq.getAndIncrement()}")
    }

    fun trimMessagesAtTurnBoundary(
        messages: List<SecureConfigStore.StoredSessionMessage>,
        maxMessages: Int = MAX_STRUCTURED_MESSAGES_PER_SESSION,
        activeAccount: PcSessionContextSupport.AgentHubAccountScope? = null,
    ): List<SecureConfigStore.StoredSessionMessage> {
        if (messages.size <= maxMessages) return messages
        val checkpoint = messages.indexOfLast { it.role == "compaction" }
        var start = messages.size - maxMessages
        // Keep the last checkpoint even when snapping forward to a newer user turn.
        if (checkpoint in 0 until start) start++
        val user = (start until messages.lastIndex).firstOrNull { messages[it].role == "user" }
        var anchor = checkpoint
        if (user != null) start = user
        else if (checkpoint < 0) {
            // No full user turn fits. Pin the request that owns the retained assistant batches.
            anchor = (start - 1 downTo 0).firstOrNull { messages[it].role == "user" } ?: -1
            if (anchor >= 0) start++
        }
        while (start < messages.size && isToolRole(messages[start].role)) start++
        if (checkpoint in 0 until start) {
            val tail = messages.drop(start)
            val anchorMsg = if (PcSessionContextSupport.hasFoldablePcControl(messages, checkpoint + 1, start, activeAccount)) {
                PcSessionContextSupport.foldDroppedPcControlAnchor(messages[checkpoint], messages, checkpoint + 1, start, activeAccount)
            } else {
                messages[checkpoint]
            }
            return listOf(anchorMsg) + tail
        }
        if (checkpoint < 0 && maxMessages > 1 && PcSessionContextSupport.hasFoldablePcControl(messages, 0, start, activeAccount)) {
            if (messages.size - start >= maxMessages) {
                var nextStart = (messages.size - maxMessages + 1).coerceAtLeast(start + 1)
                val nextUser = (nextStart until messages.lastIndex).firstOrNull { messages[it].role == "user" }
                if (nextUser != null) nextStart = nextUser
                while (nextStart < messages.size && isToolRole(messages[nextStart].role)) nextStart++
                start = nextStart
            }
            val compactAnchor = PcSessionContextSupport.foldDroppedPcControlAnchor(null, messages, 0, start, activeAccount)
            return listOf(compactAnchor) + messages.drop(start)
        }
        val tail = messages.drop(start)
        return if (anchor in 0 until start) listOf(messages[anchor]) + tail else tail
    }

    fun appendStructuredMessagesToList(
        existing: List<SecureConfigStore.StoredSessionRecord>,
        sessionId: String,
        modelId: String,
        newMessages: List<SecureConfigStore.StoredSessionMessage>,
        todos: List<SecureConfigStore.StoredTodoItem>? = null,
        titleHint: String? = null,
        activeAccount: PcSessionContextSupport.AgentHubAccountScope? = null,
    ): Pair<SecureConfigStore.StoredSessionRecord, List<SecureConfigStore.StoredSessionRecord>> {
        val now = System.currentTimeMillis()
        val mutable = existing.toMutableList()
        val idx = mutable.indexOfFirst { it.id == sessionId }
        val current = if (idx >= 0) mutable[idx] else null

        val merged = ArrayList<SecureConfigStore.StoredSessionMessage>((current?.messages?.size ?: 0) + newMessages.size)
        val indexByEntryId = HashMap<String, Int>()
        current?.messages?.forEach { m ->
            if (m.entryId.isNotBlank()) indexByEntryId[m.entryId] = merged.size
            merged.add(m)
        }
        val normalizedIncoming = normalizeNewMessages(sessionId, newMessages)
        for (msg in normalizedIncoming) {
            val prevPos = if (msg.entryId.isNotBlank()) indexByEntryId[msg.entryId] else null
            if (prevPos != null) {
                merged[prevPos] = msg
            } else {
                if (msg.entryId.isNotBlank()) indexByEntryId[msg.entryId] = merged.size
                merged.add(msg)
            }
        }
        val trimmedMsgs = trimMessagesAtTurnBoundary(merged, MAX_STRUCTURED_MESSAGES_PER_SESSION, activeAccount)

        val currentTitle = current?.title?.trim().orEmpty()
        val shouldDeriveTitle = isPlaceholderTitle(currentTitle)
        val candidateTitle = titleHint?.trim()?.take(48)?.takeIf { it.isNotEmpty() }
            ?: normalizedIncoming.firstOrNull { it.role == "user" && it.content.isNotBlank() }?.content?.trim()?.take(48)
        val finalTitle = if (shouldDeriveTitle && !candidateTitle.isNullOrEmpty()) {
            candidateTitle
        } else {
            currentTitle.ifEmpty { "Mobile Session" }
        }
        val latestTs = maxOf(now, current?.updatedAt ?: 0L, normalizedIncoming.lastOrNull()?.timestampMs ?: now)
        val resolvedModel = modelId.trim().ifEmpty { current?.modelId.orEmpty() }
        val updated = SecureConfigStore.StoredSessionRecord(
            id = sessionId,
            title = finalTitle,
            modelId = resolvedModel,
            createdAt = current?.createdAt ?: now,
            updatedAt = latestTs,
            messages = trimmedMsgs,
            pinned = current?.pinned ?: false,
            archived = current?.archived ?: false,
            harnessMode = current?.harnessMode ?: "pi-sovereign",
            executionPlane = current?.executionPlane ?: "phone-direct-api",
            strengthProfile = current?.strengthProfile.orEmpty(),
            effort = current?.effort.orEmpty(),
            todos = todos ?: current?.todos.orEmpty(),
        )
        if (idx >= 0) mutable[idx] = updated else mutable.add(0, updated)
        val sorted = retainSessions(mutable)
        return updated to sorted
    }

    fun patchMetadataInList(
        existing: List<SecureConfigStore.StoredSessionRecord>,
        sessionId: String,
        defaultModelId: String,
        title: String? = null,
        pinned: Boolean? = null,
        archived: Boolean? = null,
        modelId: String? = null,
        harnessMode: String? = null,
        executionPlane: String? = null,
        strengthProfile: String? = null,
        todos: List<SecureConfigStore.StoredTodoItem>? = null,
        effort: String? = null,
    ): Pair<SecureConfigStore.StoredSessionRecord, List<SecureConfigStore.StoredSessionRecord>> {
        val now = System.currentTimeMillis()
        val mutable = existing.toMutableList()
        val idx = mutable.indexOfFirst { it.id == sessionId }
        val current = if (idx >= 0) mutable[idx] else null
        val cleanTitle = title?.trim()?.takeIf { it.isNotEmpty() }
        val base = current ?: SecureConfigStore.StoredSessionRecord(
            id = sessionId, title = cleanTitle ?: "New Session",
            modelId = modelId?.trim()?.ifEmpty { defaultModelId } ?: defaultModelId,
            createdAt = now, updatedAt = now,
        )
        val nextUpdatedAt = if (archived == true) base.updatedAt else maxOf(now, base.updatedAt)
        val updated = base.copy(
            title = cleanTitle ?: base.title,
            modelId = modelId?.trim()?.takeIf { current != null || it.isNotEmpty() } ?: base.modelId,
            updatedAt = nextUpdatedAt,
            pinned = pinned ?: base.pinned,
            archived = archived ?: base.archived,
            harnessMode = harnessMode?.trim()?.ifEmpty { base.harnessMode } ?: base.harnessMode,
            executionPlane = executionPlane?.trim()?.ifEmpty { base.executionPlane } ?: base.executionPlane,
            strengthProfile = strengthProfile?.trim() ?: base.strengthProfile,
            effort = effort ?: base.effort,
            todos = todos ?: base.todos,
        )
        if (idx >= 0) mutable[idx] = updated else mutable.add(0, updated)
        val sorted = retainSessions(mutable)
        return updated to sorted
    }

    private data class ProjectedEntryRef(
        val entryId: String,
        val legacyIds: List<String>,
        val kind: String,
        val messageIndex: Int,
        val toolCallId: String = "",
    )

    private fun claimUniqueId(preferred: String, fallback: String, used: MutableSet<String>): String {
        val clean = preferred.trim()
        if (clean.isNotEmpty() && used.add(clean)) return clean
        if (used.add(fallback)) return fallback
        var suffix = 2
        while (!used.add("${fallback}_$suffix")) suffix += 1
        return "${fallback}_$suffix"
    }

    private fun findEntryRef(
        record: SecureConfigStore.StoredSessionRecord,
        refs: List<ProjectedEntryRef>,
        targetEntryId: String,
    ): ProjectedEntryRef? {
        val target = targetEntryId.trim()
        if (target.isEmpty()) return null
        refs.firstOrNull { it.entryId == target }?.let { return it }
        refs.firstOrNull { target in it.legacyIds }?.let { return it }
        record.messages.forEachIndexed { idx, msg ->
            if (msg.entryId == target || "${record.id}_msg_$idx" == target) {
                val kind = if (isToolRole(msg.role)) "tool_result" else msg.role
                return ProjectedEntryRef(target, emptyList(), kind, idx, msg.toolCallId.trim())
            }
        }
        return refs.firstOrNull { it.toolCallId == target }
    }

    fun findMessageIndexForEntryId(record: SecureConfigStore.StoredSessionRecord, targetEntryId: String): Int =
        findEntryRef(record, projectEntries(record), targetEntryId)?.messageIndex ?: -1

    internal fun sanitizeTrailingDanglingTools(
        messages: List<SecureConfigStore.StoredSessionMessage>,
    ): List<SecureConfigStore.StoredSessionMessage> {
        val out = messages.toMutableList()
        while (out.isNotEmpty()) {
            val last = out.last()
            if (last.role == "assistant" && last.toolCalls.isNotEmpty()) {
                if (last.content.isNotEmpty() || extractEffectiveThinking(last).isNotEmpty()) {
                    out[out.lastIndex] = last.copy(toolCalls = emptyList())
                } else {
                    out.removeAt(out.lastIndex)
                    continue
                }
                break
            }
            if (isToolRole(last.role)) {
                var toolStart = out.lastIndex
                while (toolStart > 0 && isToolRole(out[toolStart - 1].role)) toolStart -= 1
                val ownerIdx = toolStart - 1
                if (ownerIdx < 0 || out[ownerIdx].role != "assistant") {
                    while (out.size > toolStart) out.removeAt(out.lastIndex)
                    continue
                }
                val owner = out[ownerIdx]
                val trailingTools = out.subList(toolStart, out.size).toList()
                val resolvedIds = trailingTools.mapNotNull { it.toolCallId.trim().takeIf(String::isNotEmpty) }.toSet()
                val keptCalls = owner.toolCalls.filter { it.id.trim().isNotEmpty() && it.id.trim() in resolvedIds }
                if (keptCalls.isEmpty()) {
                    while (out.size > toolStart) out.removeAt(out.lastIndex)
                    continue
                }
                val keptCallIdSet = keptCalls.mapTo(HashSet()) { it.id.trim() }
                val keptTools = trailingTools.filter { it.toolCallId.trim() in keptCallIdSet }
                if (keptCalls.size != owner.toolCalls.size || keptTools.size != trailingTools.size) {
                    while (out.size > ownerIdx) out.removeAt(out.lastIndex)
                    out.add(owner.copy(toolCalls = keptCalls))
                    out.addAll(keptTools)
                }
                break
            }
            break
        }
        return out
    }

    private fun sliceBeforeEntry(
        record: SecureConfigStore.StoredSessionRecord,
        refs: List<ProjectedEntryRef>,
        beforeEntryId: String,
    ): List<SecureConfigStore.StoredSessionMessage>? {
        val hit = findEntryRef(record, refs, beforeEntryId) ?: return null
        var cutIdx = hit.messageIndex
        if (hit.kind == "tool_result") {
            var p = hit.messageIndex - 1
            while (p >= 0 && isToolRole(record.messages[p].role)) p -= 1
            if (p >= 0 && record.messages[p].role == "assistant") cutIdx = p
        }
        return sanitizeTrailingDanglingTools(record.messages.take(cutIdx))
    }

    private fun sliceInclusiveAtEntry(
        record: SecureConfigStore.StoredSessionRecord,
        refs: List<ProjectedEntryRef>,
        entryId: String,
    ): List<SecureConfigStore.StoredSessionMessage>? {
        val hit = findEntryRef(record, refs, entryId) ?: return null
        val targetMsg = record.messages[hit.messageIndex]
        if ((hit.kind == "assistant" || hit.kind == "tool_call") && targetMsg.role == "assistant" && targetMsg.toolCalls.isNotEmpty()) {
            val callIds = targetMsg.toolCalls.mapNotNull { it.id.trim().takeIf(String::isNotEmpty) }.toSet()
            var end = hit.messageIndex + 1
            while (end < record.messages.size && isToolRole(record.messages[end].role)) {
                val tid = record.messages[end].toolCallId.trim()
                if (callIds.isNotEmpty() && tid.isNotEmpty() && tid !in callIds) break
                end += 1
            }
            return sanitizeTrailingDanglingTools(record.messages.take(end))
        }
        return sanitizeTrailingDanglingTools(record.messages.take(hit.messageIndex + 1))
    }

    fun resolveTruncatedMessages(
        record: SecureConfigStore.StoredSessionRecord,
        keepCount: Int? = null,
        beforeEntryId: String? = null,
        afterEntryId: String? = null,
    ): List<SecureConfigStore.StoredSessionMessage>? {
        val refs = projectEntries(record)
        return when {
            keepCount != null -> when {
                keepCount <= 0 -> emptyList()
                keepCount >= refs.size -> record.messages
                else -> sanitizeTrailingDanglingTools(record.messages.take(refs[keepCount - 1].messageIndex + 1))
            }
            !beforeEntryId.isNullOrBlank() -> sliceBeforeEntry(record, refs, beforeEntryId)
            !afterEntryId.isNullOrBlank() -> sliceInclusiveAtEntry(record, refs, afterEntryId)
            else -> record.messages
        }
    }

    fun branchSessionInList(
        existing: List<SecureConfigStore.StoredSessionRecord>,
        sourceSessionId: String,
        entryId: String,
        newSessionId: String? = null,
        newTitle: String? = null,
    ): Pair<SecureConfigStore.StoredSessionRecord, List<SecureConfigStore.StoredSessionRecord>>? {
        val source = existing.firstOrNull { it.id == sourceSessionId } ?: return null
        val sliced = if (entryId.isBlank()) {
            sanitizeTrailingDanglingTools(source.messages)
        } else {
            sliceInclusiveAtEntry(source, projectEntries(source), entryId) ?: return null
        }
        val now = System.currentTimeMillis()
        val id = newSessionId?.trim()?.takeIf { it.isNotEmpty() }
            ?: "sess-$now-${entrySeq.getAndIncrement()}"
        val title = newTitle?.trim()?.takeIf { it.isNotEmpty() } ?: "${source.title} (分支)"
        val branched = SecureConfigStore.StoredSessionRecord(
            id = id,
            title = title,
            modelId = source.modelId,
            createdAt = now,
            updatedAt = now,
            messages = sliced,
            pinned = false,
            archived = false,
            harnessMode = source.harnessMode,
            executionPlane = source.executionPlane,
            strengthProfile = source.strengthProfile,
            effort = source.effort,
            todos = source.todos,
        )
        val mutable = existing.toMutableList()
        val dupIdx = mutable.indexOfFirst { it.id == id }
        if (dupIdx >= 0) mutable[dupIdx] = branched else mutable.add(0, branched)
        val sorted = retainSessions(mutable)
        return branched to sorted
    }

    fun exportSessionMarkdown(record: SecureConfigStore.StoredSessionRecord): Pair<String, String> {
        val sb = StringBuilder(1024)
        sb.append("# ${record.title}\n\n")
            .append("- **Session ID**: `${record.id}`\n")
            .append("- **Model**: `${record.modelId}`\n")
            .append("- **Harness Mode**: `${record.harnessMode}`\n")
            .append("- **Execution Plane**: `${record.executionPlane}`\n")
            .append("- **Updated At**: ${Instant.ofEpochMilli(record.updatedAt)}\n\n")
        if (record.todos.isNotEmpty()) {
            sb.append("## Checklist\n\n")
            for (item in record.todos) {
                val mark = when (item.status) { "completed" -> "x"; "in_progress" -> "-"; else -> " " }
                sb.append("- [$mark] ${item.title}\n")
            }
            sb.append('\n')
        }
        sb.append("## Transcript\n\n")
        for (msg in record.messages) {
            val ts = Instant.ofEpochMilli(msg.timestampMs).toString()
            when {
                msg.role == "user" -> sb.append("### User ($ts)\n\n${msg.content}\n\n")
                msg.role == "assistant" -> {
                    val thought = extractEffectiveThinking(msg)
                    if (msg.content.isNotEmpty() || thought.isNotEmpty() || msg.toolCalls.isEmpty()) {
                        sb.append("### Assistant — ${record.modelId} ($ts)\n\n")
                        if (thought.isNotEmpty()) sb.append("<details><summary>Thinking</summary>\n\n$thought\n\n</details>\n\n")
                        if (msg.content.isNotEmpty()) sb.append("${msg.content}\n\n")
                    }
                    for (tc in msg.toolCalls) sb.append("#### Tool Call: `${tc.name}` ($ts)\n\n```json\n${tc.argumentsJson}\n```\n\n")
                }
                isToolRole(msg.role) -> {
                    val status = if (msg.isError) "failed" else "completed"
                    sb.append("#### Tool Result: `${msg.toolName.ifBlank { "tool" }}` [$status]\n\n")
                    if (msg.content.isNotEmpty()) sb.append("```text\n${msg.content}\n```\n\n")
                }
                msg.role == "compaction" -> sb.append("> **Context Checkpoint ($ts)**: ${msg.content}\n\n")
            }
        }
        val slug = record.title.lowercase().replace(Regex("[^a-z0-9]+"), "-").trim('-').take(32).ifEmpty { "session" }
        return "${sb.toString().trimEnd()}\n" to "osmat-$slug-${record.id.takeLast(6)}.md"
    }

    fun sessionRecordToJson(record: SecureConfigStore.StoredSessionRecord, includeEntries: Boolean = true): JsonObject = buildJsonObject {
        put("id", record.id); put("sessionId", record.id); put("title", record.title); put("modelId", record.modelId)
        put("createdAt", record.createdAt); put("updatedAt", record.updatedAt); put("pinned", record.pinned); put("archived", record.archived)
        put("harnessMode", record.harnessMode); put("executionPlane", record.executionPlane); put("strengthProfile", record.strengthProfile)
        put("effort", record.effort)
        put("messageCount", record.messages.size)
        put("todos", buildJsonArray {
            record.todos.forEach { t -> add(buildJsonObject { put("id", t.id); put("title", t.title); put("status", t.status) }) }
        })
        if (includeEntries) {
            put("entries", buildSessionTreeEntriesJson(record))
        } else {
            put("summary", true)
            put("summaryOnly", true)
            put("entryCount", projectEntries(record, collectJson = null).size)
            put("lastPreview", deriveLastPreview(record))
            put("entries", buildJsonArray {})
        }
    }

    private fun extractEffectiveThinking(msg: SecureConfigStore.StoredSessionMessage): String =
        msg.thinking.ifBlank {
            msg.reasoningContent.ifBlank {
                msg.thinkingBlocks.mapNotNull { it.thinking.takeIf(String::isNotBlank) }.joinToString("\n")
            }
        }

    private fun parseJsonObjectOrEmpty(raw: String): JsonObject =
        runCatching { json.parseToJsonElement(raw) as? JsonObject }.getOrNull() ?: buildJsonObject {}

    internal fun buildSessionTreeEntriesJson(record: SecureConfigStore.StoredSessionRecord): JsonArray {
        val jsonEntries = ArrayList<JsonObject>(record.messages.size + 4)
        projectEntries(record, jsonEntries)
        return JsonArray(jsonEntries)
    }

    private fun projectEntries(
        record: SecureConfigStore.StoredSessionRecord,
        collectJson: MutableList<JsonObject>? = null,
    ): List<ProjectedEntryRef> {
        val resolvedMode = resolveHarnessMode(record.harnessMode)
        val errorByCallId = if (collectJson != null) HashMap<String, Boolean>() else null
        if (errorByCallId != null) {
            for (m in record.messages) {
                val cid = m.toolCallId.trim()
                if (isToolRole(m.role) && cid.isNotEmpty()) errorByCallId[cid] = m.isError
            }
        }
        val usedEntryIds = HashSet<String>(record.messages.size * 2 + 4)
        val toolCallEntryIdByCallId = HashMap<String, String>()
        val legacyTcIdByCallId = HashMap<String, String>()
        val refs = ArrayList<ProjectedEntryRef>(record.messages.size + 4)
        var prevEntryId: String? = null

        record.messages.forEachIndexed { idx, msg ->
            val fallbackMsgId = "${record.id}_msg_$idx"
            val baseId = msg.entryId.ifBlank { fallbackMsgId }
            val isoTs = if (collectJson != null) Instant.ofEpochMilli(msg.timestampMs).toString() else ""

            when {
                msg.role == "user" -> {
                    val eid = claimUniqueId(baseId, fallbackMsgId, usedEntryIds)
                    refs.add(ProjectedEntryRef(eid, listOf(fallbackMsgId, baseId), "user", idx))
                    if (collectJson != null) {
                        val parentSnap = prevEntryId
                        collectJson.add(buildJsonObject {
                            put("id", eid)
                            if (parentSnap == null) put("parentId", JsonNull) else put("parentId", parentSnap)
                            put("timestamp", isoTs); put("kind", "user"); put("harnessMode", resolvedMode)
                            if (record.modelId.isNotBlank()) put("modelId", record.modelId)
                            put("content", msg.content)
                            if (msg.imageCount > 0) put("imageCount", msg.imageCount)
                        })
                    }
                    prevEntryId = eid
                }

                msg.role == "assistant" -> {
                    val effectiveThinking = extractEffectiveThinking(msg)
                    val parsedToolArgs = if (collectJson != null && msg.toolCalls.isNotEmpty()) {
                        msg.toolCalls.map { parseJsonObjectOrEmpty(it.argumentsJson) }
                    } else emptyList()
                    if (msg.content.isNotEmpty() || effectiveThinking.isNotEmpty() || msg.toolCalls.isEmpty()) {
                        val eid = claimUniqueId(baseId, fallbackMsgId, usedEntryIds)
                        refs.add(ProjectedEntryRef(eid, listOf(fallbackMsgId, baseId), "assistant", idx))
                        if (collectJson != null) {
                            val parentSnap = prevEntryId
                            collectJson.add(buildJsonObject {
                                put("id", eid)
                                if (parentSnap == null) put("parentId", JsonNull) else put("parentId", parentSnap)
                                put("timestamp", isoTs); put("kind", "assistant"); put("harnessMode", resolvedMode)
                                if (record.modelId.isNotBlank()) put("modelId", record.modelId)
                                put("content", msg.content)
                                if (effectiveThinking.isNotEmpty()) put("thinking", effectiveThinking)
                                msg.thinkingBlocks.firstOrNull { it.signature.isNotBlank() }?.signature?.let { put("thinkingSignature", it) }
                                msg.thinkingBlocks.firstOrNull { it.redactedData.isNotBlank() }?.redactedData?.let { put("redactedThinking", it) }
                                if (msg.toolCalls.isNotEmpty()) {
                                    put("toolCalls", buildJsonArray {
                                        msg.toolCalls.forEachIndexed { tcIdx, tc ->
                                            add(buildJsonObject {
                                                put("id", tc.id); put("name", tc.name); put("inputJson", tc.argumentsJson)
                                                put("input", parsedToolArgs[tcIdx])
                                                if (tc.thoughtSignature.isNotBlank()) put("thoughtSignature", tc.thoughtSignature)
                                            })
                                        }
                                    })
                                }
                            })
                        }
                        prevEntryId = eid
                    }
                    msg.toolCalls.forEachIndexed { tcIdx, tc ->
                        val rawTcId = tc.id.trim()
                        val tcEntryId = if (rawTcId.isNotEmpty() && usedEntryIds.add(rawTcId)) {
                            rawTcId
                        } else {
                            claimUniqueId("${baseId}_tc_$tcIdx", "${baseId}_tc_${idx}_$tcIdx", usedEntryIds)
                        }
                        val legacyTcId = "${baseId}_tc_${rawTcId.ifEmpty { tcIdx.toString() }}"
                        if (rawTcId.isNotEmpty()) {
                            toolCallEntryIdByCallId[rawTcId] = tcEntryId
                            legacyTcIdByCallId[rawTcId] = legacyTcId
                        }
                        refs.add(ProjectedEntryRef(tcEntryId, listOf(legacyTcId, "${baseId}_tc_$tcIdx"), "tool_call", idx, rawTcId))
                        if (collectJson != null) {
                            val status = if (errorByCallId?.get(rawTcId) == true) "failed" else "completed"
                            val parentSnap = prevEntryId
                            collectJson.add(buildJsonObject {
                                put("id", tcEntryId)
                                if (parentSnap == null) put("parentId", JsonNull) else put("parentId", parentSnap)
                                put("timestamp", isoTs); put("kind", "tool_call"); put("harnessMode", resolvedMode)
                                if (record.modelId.isNotBlank()) put("modelId", record.modelId)
                                put("title", "Tool Call (${tc.name})"); put("toolCallId", tc.id); put("toolName", tc.name)
                                put("toolInput", parsedToolArgs[tcIdx]); put("toolStatus", status)
                            })
                        }
                        prevEntryId = tcEntryId
                    }
                }

                isToolRole(msg.role) -> {
                    val rawCallId = msg.toolCallId.trim()
                    val pairedTcId = rawCallId.takeIf { it.isNotEmpty() }?.let { toolCallEntryIdByCallId[it] }
                    val trEntryId = if (pairedTcId != null) {
                        claimUniqueId("${pairedTcId}_res", "${baseId}_res", usedEntryIds)
                    } else {
                        claimUniqueId(baseId, fallbackMsgId, usedEntryIds)
                    }
                    val legacyPair = rawCallId.takeIf { it.isNotEmpty() }?.let { legacyTcIdByCallId[it] }
                    val legacyIds = buildList(3) {
                        add(fallbackMsgId); add(baseId)
                        if (legacyPair != null) add("${legacyPair}_res")
                    }
                    refs.add(ProjectedEntryRef(trEntryId, legacyIds, "tool_result", idx, rawCallId))
                    if (collectJson != null) {
                        val trParent = prevEntryId
                        collectJson.add(buildJsonObject {
                            put("id", trEntryId)
                            if (trParent == null) put("parentId", JsonNull) else put("parentId", trParent)
                            put("timestamp", isoTs); put("kind", "tool_result"); put("harnessMode", resolvedMode)
                            if (record.modelId.isNotBlank()) put("modelId", record.modelId)
                            put("title", "Tool Result (${msg.toolName.ifBlank { "tool" }})")
                            put("toolCallId", msg.toolCallId); put("toolName", msg.toolName)
                            put("toolStatus", if (msg.isError) "failed" else "completed"); put("isError", msg.isError)
                            put("content", msg.content)
                            if (msg.durationMs > 0L) put("durationMs", msg.durationMs)
                        })
                    }
                    prevEntryId = trEntryId
                }

                msg.role == "compaction" -> {
                    val eid = claimUniqueId(baseId, fallbackMsgId, usedEntryIds)
                    refs.add(ProjectedEntryRef(eid, listOf(fallbackMsgId, baseId), "compaction", idx))
                    if (collectJson != null) {
                        val parentSnap = prevEntryId
                        collectJson.add(buildJsonObject {
                            put("id", eid)
                            if (parentSnap == null) put("parentId", JsonNull) else put("parentId", parentSnap)
                            put("timestamp", isoTs); put("kind", "compaction"); put("harnessMode", resolvedMode)
                            if (msg.retainedTokens > 0) put("tokenEstimate", msg.retainedTokens)
                            put("content", msg.content)
                        })
                    }
                    prevEntryId = eid
                }
            }
        }
        return refs
    }

    fun applyMemoryOperation(
        targetLabel: String,
        operation: String,
        current: String,
        cap: Int,
        content: String,
        oldText: String,
        writer: (String) -> Result<String>,
    ): JsonObject {
        val op = operation.trim().lowercase()
        val nextContent: String = when (op) {
            "read" -> return buildJsonObject {
                put("ok", true); put("target", targetLabel); put("content", current); put("chars", current.length); put("maxChars", cap)
            }
            "clear" -> ""
            "write", "set" -> content
            "append", "add" -> {
                val note = content.trim()
                if (note.isEmpty()) return buildJsonObject { put("ok", false); put("error", "empty_memory") }
                if (current.lineSequence().any { it.trim().equals(note, ignoreCase = true) }) {
                    return buildJsonObject { put("ok", true); put("chars", current.length); put("maxChars", cap) }
                }
                if (current.isBlank()) note else "$current\n$note"
            }
            "replace" -> {
                if (oldText.isEmpty() || !current.contains(oldText)) {
                    return buildJsonObject { put("ok", false); put("error", "old_text_not_found"); put("chars", current.length); put("maxChars", cap) }
                }
                current.replaceFirst(oldText, content)
            }
            else -> return buildJsonObject { put("ok", false); put("error", "unsupported_memory_operation:$op") }
        }
        return writer(nextContent).fold(
            onSuccess = { saved ->
                buildJsonObject { put("ok", true); put("target", targetLabel); put("content", saved); put("chars", saved.length); put("maxChars", cap) }
            },
            onFailure = { err ->
                buildJsonObject { put("ok", false); put("error", err.message ?: "memory_limit_exceeded"); put("chars", current.length); put("maxChars", cap) }
            },
        )
    }

    data class SessionSearchHit(
        val sessionId: String,
        val title: String,
        val updatedAt: String,
        val snippet: String,
        val entryId: String? = null,
    ) {
        fun toJson(): JsonObject = buildJsonObject {
            put("sessionId", sessionId)
            put("title", title)
            put("updatedAt", updatedAt)
            put("snippet", snippet)
            if (!entryId.isNullOrBlank()) put("entryId", entryId)
        }
    }

    fun extractSearchSnippet(raw: String, query: String, maxLen: Int = 180): String {
        val cleaned = raw.replace(Regex("\\s+"), " ").trim()
        if (cleaned.length <= maxLen) return cleaned
        val idx = cleaned.indexOf(query, ignoreCase = true)
        if (idx < 0) return cleaned.take(maxLen - 1).trimEnd() + "…"
        val halfBefore = (maxLen - query.length).coerceAtLeast(0) / 3
        val start = (idx - halfBefore).coerceAtLeast(0)
        val end = (start + maxLen).coerceAtMost(cleaned.length)
        val adjustedStart = (end - maxLen).coerceAtLeast(0)
        val prefix = if (adjustedStart > 0) "…" else ""
        val suffix = if (end < cleaned.length) "…" else ""
        return prefix + cleaned.substring(adjustedStart, end).trim() + suffix
    }

    fun searchSessions(
        sessions: List<SecureConfigStore.StoredSessionRecord>,
        query: String,
        limit: Int = 20,
        offset: Int = 0,
        activeAccount: PcSessionContextSupport.AgentHubAccountScope? = null,
    ): List<SessionSearchHit> {
        val clean = query.trim()
        if (clean.isEmpty()) return emptyList()
        val capped = limit.coerceIn(1, 100)
        val safeOffset = offset.coerceAtLeast(0)
        val allHits = ArrayList<SessionSearchHit>()

        for (record in sessions) {
            val updatedIso = Instant.ofEpochMilli(record.updatedAt).toString()
            var matchedMessage = false
            var projectedByMsgIdx: Map<Int, String>? = null
            val toolCallNames = if (activeAccount != null) PcSessionContextSupport.buildToolCallNameIndex(record.messages) else emptyMap()
            for (idx in record.messages.indices.reversed()) {
                val msg = record.messages[idx]
                val visibleContent = PcSessionContextSupport.visibleToolContentForAccount(msg, activeAccount, toolCallNames) ?: continue
                val body = when {
                    visibleContent.contains(clean, ignoreCase = true) -> visibleContent
                    extractEffectiveThinking(msg).contains(clean, ignoreCase = true) -> extractEffectiveThinking(msg)
                    else -> null
                } ?: continue
                if (projectedByMsgIdx == null) {
                    val refs = projectEntries(record)
                    projectedByMsgIdx = refs
                        .groupBy { it.messageIndex }
                        .mapValues { (_, list) ->
                            list.firstOrNull { it.kind != "tool_call" }?.entryId ?: list.first().entryId
                        }
                }
                val entryId = projectedByMsgIdx[idx] ?: msg.entryId.ifBlank { "${record.id}_msg_$idx" }
                allHits.add(
                    SessionSearchHit(
                        sessionId = record.id,
                        title = record.title,
                        updatedAt = updatedIso,
                        snippet = extractSearchSnippet(body, clean),
                        entryId = entryId,
                    ),
                )
                matchedMessage = true
            }
            if (!matchedMessage && record.title.contains(clean, ignoreCase = true)) {
                allHits.add(
                    SessionSearchHit(
                        sessionId = record.id,
                        title = record.title,
                        updatedAt = updatedIso,
                        snippet = extractSearchSnippet(record.title, clean),
                        entryId = null,
                    ),
                )
            }
        }
        return allHits.drop(safeOffset).take(capped)
    }
}
