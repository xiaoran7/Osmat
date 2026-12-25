package dev.tanner.osmat.security

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Bounded turn-boundary history trimmer for [SessionStoreSupport].
 *
 * Keeps stored session histories within `maxMessages` without letting a distant tail
 * `user` follow-up wipe recent assistant/tool batches, while preserving `compaction`
 * anchors, owning `user` requests, assistant-tool pairing, and folded `pc_control`
 * + `tool_search` metadata.
 *
 * Author: Tanner
 */
internal object SessionHistoryTrimmer {

    const val MAX_TURN_SNAP_LOOKAHEAD = 16

    private val json = Json { ignoreUnknownKeys = true }

    fun trimMessagesAtTurnBoundary(
        messages: List<SecureConfigStore.StoredSessionMessage>,
        maxMessages: Int = SessionStoreSupport.MAX_STRUCTURED_MESSAGES_PER_SESSION,
        activeAccount: PcSessionContextSupport.AgentHubAccountScope? = null,
    ): List<SecureConfigStore.StoredSessionMessage> {
        if (maxMessages <= 0) return emptyList()
        if (messages.size <= maxMessages) return messages

        val checkpoint = messages.indexOfLast { it.role == "compaction" && !it.foldOnly }
        val rawStart = messages.size - maxMessages
        var start = rawStart
        var anchor = checkpoint

        val jumpToPostCheckpoint = checkpoint >= rawStart &&
            (checkpoint + 1 until messages.size).any { messages[it].role == "user" }

        if (jumpToPostCheckpoint) {
            // Stale pre-compaction messages pushed the history over maxMessages after a new user turn.
            start = checkpoint + 1
        } else {
            // Keep the last checkpoint even when snapping forward to a newer user turn.
            if (checkpoint in 0 until start) start++
            val user = findBoundedUserTurn(messages, start, maxMessages)
            if (user != null) {
                start = user
            } else if (checkpoint < 0) {
                // No user turn inside the bounded lookahead. Pin the request that owns the retained batches.
                anchor = (start - 1 downTo 0).firstOrNull { messages[it].role == "user" } ?: -1
                if (anchor >= 0) start++
            }
        }

        while (start < messages.size && SessionStoreSupport.isToolRole(messages[start].role)) start++

        if (checkpoint in 0 until start) {
            val tail = messages.drop(start)
            val hasPcControl = PcSessionContextSupport.hasFoldablePcControl(messages, checkpoint + 1, start, activeAccount)
            val droppedTools = extractDroppedActivatedTools(messages, checkpoint + 1, start)
            val anchorMsg = if (hasPcControl || droppedTools.isNotEmpty()) {
                foldCheckpointAnchor(
                    existingAnchor = messages[checkpoint],
                    messages = messages,
                    droppedFrom = checkpoint + 1,
                    droppedTo = start,
                    activeAccount = activeAccount,
                    hasPcControl = hasPcControl,
                    droppedTools = droppedTools,
                )
            } else {
                messages[checkpoint]
            }
            return listOf(anchorMsg) + tail
        }

        if (checkpoint < 0 && maxMessages > 1) {
            val initialHasPcControl = PcSessionContextSupport.hasFoldablePcControl(messages, 0, start, activeAccount)
            val initialDroppedTools = extractDroppedActivatedTools(messages, 0, start)
            if (initialHasPcControl || initialDroppedTools.isNotEmpty()) {
                if (messages.size - start >= maxMessages) {
                    var nextStart = (messages.size - maxMessages + 1).coerceAtLeast(start + 1)
                    val nextUser = findBoundedUserTurn(messages, nextStart, maxMessages)
                    if (nextUser != null) nextStart = nextUser
                    while (nextStart < messages.size && SessionStoreSupport.isToolRole(messages[nextStart].role)) nextStart++
                    start = nextStart
                }
                val hasPcControl = initialHasPcControl || PcSessionContextSupport.hasFoldablePcControl(messages, 0, start, activeAccount)
                val droppedTools = extractDroppedActivatedTools(messages, 0, start)
                val compactAnchor = foldCheckpointAnchor(
                    existingAnchor = null,
                    messages = messages,
                    droppedFrom = 0,
                    droppedTo = start,
                    activeAccount = activeAccount,
                    hasPcControl = hasPcControl,
                    droppedTools = droppedTools,
                )
                return listOf(compactAnchor) + messages.drop(start)
            }
        }

        val tail = messages.drop(start)
        return if (anchor in 0 until start) listOf(messages[anchor]) + tail else tail
    }

    private fun findBoundedUserTurn(
        messages: List<SecureConfigStore.StoredSessionMessage>,
        fromIndex: Int,
        maxMessages: Int,
    ): Int? {
        val lookahead = minOf(MAX_TURN_SNAP_LOOKAHEAD, maxMessages / 4)
        if (lookahead <= 0) return null
        val searchEndExclusive = minOf(messages.lastIndex, fromIndex + lookahead)
        if (fromIndex >= searchEndExclusive) return null
        return (fromIndex until searchEndExclusive).firstOrNull { messages[it].role == "user" }
    }

    internal fun extractDroppedActivatedTools(
        messages: List<SecureConfigStore.StoredSessionMessage>,
        fromIndex: Int,
        toIndex: Int,
    ): List<String> {
        val safeFrom = fromIndex.coerceAtLeast(0)
        val safeTo = toIndex.coerceAtMost(messages.size)
        if (safeFrom >= safeTo) return emptyList()
        val tools = LinkedHashSet<String>()
        for (i in safeFrom until safeTo) {
            val entry = messages[i]
            if (!SessionStoreSupport.isToolRole(entry.role) || entry.toolName != "tool_search" || entry.isError) continue
            val obj = runCatching { json.parseToJsonElement(entry.content) as? JsonObject }.getOrNull() ?: continue
            val arr = obj["activated"] as? JsonArray ?: continue
            for (elem in arr) {
                val prim = elem as? JsonPrimitive ?: continue
                if (prim.isString && prim.content.isNotBlank()) tools.add(prim.content)
            }
        }
        return tools.toList()
    }

    private fun foldCheckpointAnchor(
        existingAnchor: SecureConfigStore.StoredSessionMessage?,
        messages: List<SecureConfigStore.StoredSessionMessage>,
        droppedFrom: Int,
        droppedTo: Int,
        activeAccount: PcSessionContextSupport.AgentHubAccountScope?,
        hasPcControl: Boolean,
        droppedTools: List<String>,
    ): SecureConfigStore.StoredSessionMessage {
        val base = when {
            hasPcControl -> PcSessionContextSupport.foldDroppedPcControlAnchor(
                existingAnchor,
                messages,
                droppedFrom,
                droppedTo,
                activeAccount,
            )
            existingAnchor != null -> existingAnchor
            else -> {
                val anchorTs = messages[(droppedTo - 1).coerceIn(0, messages.lastIndex)].timestampMs
                SecureConfigStore.StoredSessionMessage(
                    role = "compaction",
                    content = "Preserved activated tools across history trim.",
                    timestampMs = anchorTs,
                    entryId = "trim_tools_$anchorTs",
                    keepRecentTurns = 2,
                    foldOnly = false,
                )
            }
        }
        if (droppedTools.isEmpty()) return base
        val prevCtx = base.checkpointContext
        val initialRequest = prevCtx?.initialRequest?.takeIf { it.isNotEmpty() }
            ?: messages.firstOrNull { it.role == "user" }?.content?.take(220).orEmpty()
        val mergedTools = (prevCtx?.tools.orEmpty() + droppedTools).distinct()
        return base.copy(
            checkpointContext = SecureConfigStore.StoredContext(
                initialRequest = initialRequest,
                tools = mergedTools,
                pcSessions = prevCtx?.pcSessions.orEmpty(),
            ),
        )
    }
}
