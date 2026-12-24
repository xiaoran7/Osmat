package dev.tanner.osmat.security

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Pure `pc_control` session-state merging, reset-cursor tracking, active-session
 * prioritization (up to 8 concurrent sessions), and dropped-turn folding helpers shared
 * by [SessionStoreSupport] and `OnDeviceContextTools`.
 *
 * Author: Tanner
 */
internal object PcSessionContextSupport {

    const val MAX_RETAINED_PC_SESSIONS = 8

    private val json = Json { ignoreUnknownKeys = true }
    private val UNRESOLVED_COMMAND_STATUSES = setOf("queued", "indeterminate", "pending")

    data class MergeResult(
        val sessions: List<JsonObject>,
        val sawPcControl: Boolean,
    )

    private data class PcSessionMergeState(
        val runnerId: String,
        val hubSessionId: String,
        val cursor: Long,
        val commandId: String? = null,
        val status: String? = null,
        val state: String? = null,
        val code: String? = null,
    )

    private fun isUnresolvedCommandStatus(status: String?): Boolean =
        status.isNullOrBlank() || status.lowercase() in UNRESOLVED_COMMAND_STATUSES

    private fun isPrioritySession(state: PcSessionMergeState): Boolean =
        (state.commandId != null && isUnresolvedCommandStatus(state.status)) ||
            state.state.equals("running", ignoreCase = true)

    private fun JsonElement?.strOrNull(): String? {
        val prim = this as? JsonPrimitive ?: return null
        return if (prim.isString) prim.content else null
    }

    private fun JsonElement?.nonNegativeLongOrNull(): Long? {
        val prim = this as? JsonPrimitive ?: return null
        return prim.content.toLongOrNull()?.takeIf { it >= 0L }
    }

    fun JsonElement?.isStrictJsonTrue(): Boolean {
        val prim = this as? JsonPrimitive ?: return false
        return !prim.isString && prim.content == "true"
    }

    private fun parsePcControlObject(msg: SecureConfigStore.StoredSessionMessage): JsonObject? {
        if (!SessionStoreSupport.isToolRole(msg.role) || msg.toolName != "pc_control") return null
        val obj = runCatching { json.parseToJsonElement(msg.content) as? JsonObject }.getOrNull() ?: return null
        val runner = obj["runnerId"].strOrNull()?.trim().orEmpty()
        val hub = obj["hubSessionId"].strOrNull()?.trim().orEmpty()
        val cursor = obj["cursor"].nonNegativeLongOrNull() ?: return null
        if (runner.isEmpty() || hub.isEmpty()) return null
        return obj
    }

    fun hasFoldablePcControl(
        messages: List<SecureConfigStore.StoredSessionMessage>,
        fromIndex: Int,
        toIndex: Int,
    ): Boolean {
        val safeFrom = fromIndex.coerceAtLeast(0)
        val safeTo = toIndex.coerceAtMost(messages.size)
        for (i in safeFrom until safeTo) {
            if (parsePcControlObject(messages[i]) != null) return true
        }
        return false
    }

    fun mergePcSessions(
        seed: List<JsonObject>,
        messages: List<SecureConfigStore.StoredSessionMessage>,
        cap: Int = MAX_RETAINED_PC_SESSIONS,
    ): MergeResult {
        val sessionMap = LinkedHashMap<Pair<String, String>, PcSessionMergeState>()
        for (saved in seed) {
            val runner = saved["runnerId"].strOrNull()?.trim().orEmpty()
            val hub = saved["hubSessionId"].strOrNull()?.trim().orEmpty()
            val cursor = (saved["after"] ?: saved["cursor"]).nonNegativeLongOrNull() ?: continue
            if (runner.isEmpty() || hub.isEmpty()) continue
            val key = runner to hub
            sessionMap.remove(key)
            sessionMap[key] = PcSessionMergeState(
                runnerId = runner,
                hubSessionId = hub,
                cursor = cursor,
                commandId = saved["commandId"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() },
                status = saved["status"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() },
                state = saved["state"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() },
                code = saved["code"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() },
            )
        }

        var sawPcControl = false
        for (entry in messages) {
            val page = parsePcControlObject(entry) ?: continue
            val runner = page["runnerId"].strOrNull()?.trim().orEmpty()
            val hub = page["hubSessionId"].strOrNull()?.trim().orEmpty()
            val rawCursor = page["cursor"].nonNegativeLongOrNull() ?: continue
            sawPcControl = true

            val key = runner to hub
            val prev = sessionMap[key]
            val isReset = page["reset"].isStrictJsonTrue()
            val cursor = if (prev != null && !isReset) maxOf(prev.cursor, rawCursor) else rawCursor
            val isLocal = page["local"].isStrictJsonTrue()
            val incomingCommandId = page["commandId"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            val incomingStatus = page["status"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            val incomingState = page["state"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            val incomingCode = page["code"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }

            val mergedCommandId: String?
            val mergedStatus: String?
            val mergedCode: String?
            when {
                isLocal -> {
                    mergedCommandId = null
                    mergedStatus = incomingStatus
                    mergedCode = incomingCode
                }
                incomingCommandId != null -> {
                    mergedCommandId = incomingCommandId
                    val sameCmd = prev != null && prev.commandId == incomingCommandId
                    mergedStatus = incomingStatus ?: if (sameCmd) prev.status else null
                    mergedCode = incomingCode ?: if (sameCmd && incomingStatus == null) prev.code else null
                }
                incomingStatus != null && !isUnresolvedCommandStatus(incomingStatus) -> {
                    mergedCommandId = null
                    mergedStatus = incomingStatus
                    mergedCode = incomingCode
                }
                prev?.commandId != null && isUnresolvedCommandStatus(prev.status) -> {
                    mergedCommandId = prev.commandId
                    mergedStatus = incomingStatus ?: prev.status
                    mergedCode = incomingCode ?: prev.code
                }
                else -> {
                    mergedCommandId = null
                    mergedStatus = incomingStatus
                    mergedCode = incomingCode
                }
            }

            sessionMap.remove(key)
            sessionMap[key] = PcSessionMergeState(
                runnerId = runner,
                hubSessionId = hub,
                cursor = cursor,
                commandId = mergedCommandId,
                status = mergedStatus,
                state = incomingState ?: prev?.state,
                code = mergedCode,
            )
        }

        val retained = selectRetainedSessions(sessionMap.values.toList(), cap).map { s ->
            buildJsonObject {
                put("runnerId", s.runnerId)
                put("hubSessionId", s.hubSessionId)
                put("after", s.cursor)
                s.commandId?.let { put("commandId", it) }
                s.status?.let { put("status", it) }
                s.state?.let { put("state", it) }
                s.code?.let { put("code", it) }
            }
        }
        return MergeResult(retained, sawPcControl)
    }

    private fun selectRetainedSessions(
        all: List<PcSessionMergeState>,
        cap: Int,
    ): List<PcSessionMergeState> {
        if (all.size <= cap) return all
        val priority = ArrayList<Int>()
        val other = ArrayList<Int>()
        all.forEachIndexed { idx, s ->
            if (isPrioritySession(s)) priority.add(idx) else other.add(idx)
        }
        val keptIndices = HashSet<Int>(cap * 2)
        if (priority.size >= cap) {
            keptIndices.addAll(priority.takeLast(cap))
        } else {
            keptIndices.addAll(priority)
            keptIndices.addAll(other.takeLast(cap - priority.size))
        }
        return all.filterIndexed { idx, _ -> idx in keptIndices }
    }

    fun foldDroppedPcControlAnchor(
        existingAnchor: SecureConfigStore.StoredSessionMessage?,
        messages: List<SecureConfigStore.StoredSessionMessage>,
        droppedFrom: Int,
        droppedTo: Int,
    ): SecureConfigStore.StoredSessionMessage {
        val prevCtx = existingAnchor?.checkpointContext
        val dropped = messages.subList(droppedFrom.coerceAtLeast(0), droppedTo.coerceAtMost(messages.size))
        val merged = mergePcSessions(prevCtx?.pcSessions.orEmpty(), dropped)
        val initialRequest = prevCtx?.initialRequest?.takeIf { it.isNotEmpty() }
            ?: messages.firstOrNull { it.role == "user" }?.content?.take(220).orEmpty()
        val tools = (prevCtx?.tools.orEmpty() + "pc_control").distinct()
        val nextCtx = SecureConfigStore.StoredContext(
            initialRequest = initialRequest,
            tools = tools,
            pcSessions = merged.sessions,
        )
        if (existingAnchor != null) {
            return existingAnchor.copy(checkpointContext = nextCtx)
        }
        val anchorTs = messages[(droppedTo - 1).coerceIn(0, messages.lastIndex)].timestampMs
        return SecureConfigStore.StoredSessionMessage(
            role = "compaction",
            content = "Preserved delegated PC session state across history trim.",
            timestampMs = anchorTs,
            entryId = "trim_pc_$anchorTs",
            keepRecentTurns = 2,
            foldOnly = false,
            checkpointContext = nextCtx,
        )
    }
}
