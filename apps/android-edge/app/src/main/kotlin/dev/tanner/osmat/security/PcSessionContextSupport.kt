package dev.tanner.osmat.security

import dev.tanner.osmat.keepalive.HttpOriginGuard
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Locale

/**
 * Pure `pc_control` session-state account filtering, merging, reset-cursor tracking,
 * active-session prioritization (up to 8 concurrent sessions), and dropped-turn folding
 * helpers shared by [SessionStoreSupport], `OnDeviceContextTools`, and `OnDeviceAgentHelpers`.
 *
 * Author: Tanner
 */
internal object PcSessionContextSupport {

    const val MAX_RETAINED_PC_SESSIONS = 8
    const val PC_SESSION_ORIGIN_KEY = "agentHubOrigin"
    const val PC_SESSION_AUTH_FP_KEY = "agentHubAuthFingerprint"
    const val CONTEXT_CHECKPOINT_TOOL_NAME = "context_checkpoint"

    private val json = Json { ignoreUnknownKeys = true }
    private val UNRESOLVED_COMMAND_STATUSES = setOf("queued", "indeterminate", "pending")
    private val ACTIVE_COMMAND_STATUSES = setOf("accepted", "running", "queued", "pending", "indeterminate")
    private val PRIORITY_ACTIVE_STATUSES = setOf("accepted", "running")
    private val TERMINAL_SESSION_STATES = setOf("idle", "completed", "failed", "cancelled")
    private val REMOTE_PC_TOOL_NAMES = setOf("pc_control", "pc_list_devices")

    data class SanitizedToolResult(
        val content: String,
        val isError: Boolean,
        val redacted: Boolean,
        val fullyRedacted: Boolean = false,
    )

    data class AgentHubAccountScope(
        val origin: String,
        val authFingerprint: String,
    ) {
        val isConfigured: Boolean get() = origin.isNotEmpty() && authFingerprint.isNotEmpty()

        companion object {
            fun fromConfig(cfg: SecureConfigStore.AgentHubGatewayConfig): AgentHubAccountScope =
                AgentHubAccountScope(
                    origin = HttpOriginGuard.extractNormalizedOrigin(cfg.baseUrl),
                    authFingerprint = SecureConfigStore.computeAgentHubAuthFingerprint(cfg.token, cfg.cookie),
                )
        }
    }

    data class MergeResult(
        val sessions: List<JsonObject>,
        val sawPcControl: Boolean,
    )

    private data class PcSessionMergeState(
        val runnerId: String,
        val hubSessionId: String,
        val workspaceId: String? = null,
        val cursor: Long,
        val commandId: String? = null,
        val status: String? = null,
        val state: String? = null,
        val code: String? = null,
        val hasMore: Boolean = false,
        val agentHubOrigin: String? = null,
        val agentHubAuthFingerprint: String? = null,
    )

    private data class ParsedPcControlPayload(
        val root: JsonObject,
        val data: JsonObject,
        val runnerId: String,
        val hubSessionId: String,
        val cursor: Long,
    )

    fun isRemotePcToolName(toolName: String?): Boolean =
        toolName?.trim()?.lowercase(Locale.US) in REMOTE_PC_TOOL_NAMES

    fun isContextCheckpointToolName(toolName: String?): Boolean =
        toolName?.trim()?.equals(CONTEXT_CHECKPOINT_TOOL_NAME, ignoreCase = true) == true

    fun buildToolCallNameIndex(
        messages: List<SecureConfigStore.StoredSessionMessage>,
    ): Map<String, String> {
        val index = HashMap<String, String>()
        for (msg in messages) {
            if (msg.toolCalls.isEmpty()) continue
            for (tc in msg.toolCalls) {
                val cid = tc.id.trim()
                val name = tc.name.trim()
                if (cid.isNotEmpty() && name.isNotEmpty()) index[cid] = name
            }
        }
        return index
    }

    fun resolveStoredToolName(
        msg: SecureConfigStore.StoredSessionMessage,
        toolCallNames: Map<String, String> = emptyMap(),
    ): String {
        val direct = msg.toolName.trim()
        if (direct.isNotEmpty()) return direct
        val cid = msg.toolCallId.trim()
        return if (cid.isNotEmpty()) toolCallNames[cid]?.trim().orEmpty() else ""
    }

    private fun hasAccountTag(obj: JsonObject): Boolean =
        PC_SESSION_ORIGIN_KEY in obj || PC_SESSION_AUTH_FP_KEY in obj

    fun payloadHasMismatchedAccountTag(
        rawContent: String,
        activeAccount: AgentHubAccountScope,
    ): Boolean {
        if (!rawContent.contains(PC_SESSION_ORIGIN_KEY) && !rawContent.contains(PC_SESSION_AUTH_FP_KEY)) return false
        val parsed = runCatching { json.parseToJsonElement(rawContent) }.getOrNull() ?: return false
        return when (parsed) {
            is JsonObject -> hasAccountTag(parsed) && !pcSessionMatchesAccount(parsed, activeAccount)
            is JsonArray -> parsed.any { elem ->
                elem is JsonObject && hasAccountTag(elem) && !pcSessionMatchesAccount(elem, activeAccount)
            }
            else -> false
        }
    }

    fun extractAccountScopeFromJson(rawJson: String): AgentHubAccountScope? {
        val obj = runCatching { json.parseToJsonElement(rawJson) as? JsonObject }.getOrNull() ?: return null
        val origin = HttpOriginGuard.extractNormalizedOrigin(obj[PC_SESSION_ORIGIN_KEY].strOrNull())
        val fp = obj[PC_SESSION_AUTH_FP_KEY].strOrNull()?.trim().orEmpty()
        if (origin.isEmpty() || fp.isEmpty()) return null
        return AgentHubAccountScope(origin = origin, authFingerprint = fp)
    }

    private fun isRecallItemVisibleForAccount(
        item: JsonObject,
        activeAccount: AgentHubAccountScope,
    ): Boolean {
        val itemToolName = item["toolName"].strOrNull()?.trim().orEmpty()
        val itemRole = item["role"].strOrNull()?.trim().orEmpty()
        val requiresAccountMatch = hasAccountTag(item) ||
            isRemotePcToolName(itemToolName) ||
            (SessionStoreSupport.isToolRole(itemRole) && itemToolName.isEmpty())
        if (!requiresAccountMatch) return true
        return pcSessionMatchesAccount(item, activeAccount)
    }

    private fun isLegacyFoldedContextCheckpoint(rawContent: String): Boolean =
        rawContent.startsWith("[Folded ") &&
            !rawContent.contains(PC_SESSION_ORIGIN_KEY) &&
            !rawContent.contains(PC_SESSION_AUTH_FP_KEY)

    fun sanitizeContextCheckpointContentForAccount(
        rawContent: String,
        isError: Boolean,
        activeAccount: AgentHubAccountScope?,
    ): SanitizedToolResult {
        if (activeAccount == null) return SanitizedToolResult(rawContent, isError, redacted = false)
        val parsed = runCatching { json.parseToJsonElement(rawContent) }.getOrNull()
        if (parsed == null) {
            if (isLegacyFoldedContextCheckpoint(rawContent)) {
                return SanitizedToolResult(rawContent, isError, redacted = false)
            }
            return SanitizedToolResult(
                content = redactedCrossAccountToolContent(CONTEXT_CHECKPOINT_TOOL_NAME),
                isError = true,
                redacted = true,
                fullyRedacted = true,
            )
        }
        return when (parsed) {
            is JsonArray -> {
                if (parsed.isEmpty()) return SanitizedToolResult(rawContent, isError, redacted = false)
                val kept = ArrayList<JsonElement>(parsed.size)
                var droppedAny = false
                for (elem in parsed) {
                    val obj = elem as? JsonObject
                    if (obj != null && isRecallItemVisibleForAccount(obj, activeAccount)) {
                        kept.add(obj)
                    } else {
                        droppedAny = true
                    }
                }
                when {
                    !droppedAny -> SanitizedToolResult(rawContent, isError, redacted = false)
                    kept.isEmpty() -> SanitizedToolResult(
                        content = redactedCrossAccountToolContent(CONTEXT_CHECKPOINT_TOOL_NAME),
                        isError = true,
                        redacted = true,
                        fullyRedacted = true,
                    )
                    else -> SanitizedToolResult(
                        content = buildJsonArray { kept.forEach { add(it) } }.toString(),
                        isError = isError,
                        redacted = true,
                        fullyRedacted = false,
                    )
                }
            }
            is JsonObject -> {
                if (!hasAccountTag(parsed) || pcSessionMatchesAccount(parsed, activeAccount)) {
                    SanitizedToolResult(rawContent, isError, redacted = false)
                } else {
                    SanitizedToolResult(
                        content = redactedCrossAccountToolContent(CONTEXT_CHECKPOINT_TOOL_NAME),
                        isError = true,
                        redacted = true,
                        fullyRedacted = true,
                    )
                }
            }
            else -> SanitizedToolResult(
                content = redactedCrossAccountToolContent(CONTEXT_CHECKPOINT_TOOL_NAME),
                isError = true,
                redacted = true,
                fullyRedacted = true,
            )
        }
    }

    fun sanitizeStoredToolResultForAccount(
        msg: SecureConfigStore.StoredSessionMessage,
        activeAccount: AgentHubAccountScope?,
        toolCallNames: Map<String, String> = emptyMap(),
    ): SanitizedToolResult {
        if (!SessionStoreSupport.isToolRole(msg.role) || activeAccount == null) {
            return SanitizedToolResult(msg.content, msg.isError, redacted = false)
        }
        val resolvedName = resolveStoredToolName(msg, toolCallNames)
        if (isContextCheckpointToolName(resolvedName)) {
            return sanitizeContextCheckpointContentForAccount(msg.content, msg.isError, activeAccount)
        }
        if (isToolMessageVisibleForAccount(msg, activeAccount, toolCallNames)) {
            return SanitizedToolResult(msg.content, msg.isError, redacted = false)
        }
        return SanitizedToolResult(
            content = redactedCrossAccountToolContent(resolvedName),
            isError = true,
            redacted = true,
            fullyRedacted = true,
        )
    }

    fun visibleToolContentForAccount(
        msg: SecureConfigStore.StoredSessionMessage,
        activeAccount: AgentHubAccountScope?,
        toolCallNames: Map<String, String> = emptyMap(),
    ): String? {
        if (!SessionStoreSupport.isToolRole(msg.role) || activeAccount == null) return msg.content
        val resolvedName = resolveStoredToolName(msg, toolCallNames)
        if (isContextCheckpointToolName(resolvedName)) {
            val sanitized = sanitizeContextCheckpointContentForAccount(msg.content, msg.isError, activeAccount)
            return if (sanitized.fullyRedacted) null else sanitized.content
        }
        return if (isToolMessageVisibleForAccount(msg, activeAccount, toolCallNames)) msg.content else null
    }

    fun isToolMessageVisibleForAccount(
        msg: SecureConfigStore.StoredSessionMessage,
        activeAccount: AgentHubAccountScope?,
        toolCallNames: Map<String, String> = emptyMap(),
    ): Boolean {
        if (!SessionStoreSupport.isToolRole(msg.role) || activeAccount == null) return true
        val resolvedName = resolveStoredToolName(msg, toolCallNames)
        if (isContextCheckpointToolName(resolvedName)) {
            return !sanitizeContextCheckpointContentForAccount(msg.content, msg.isError, activeAccount).redacted
        }
        if (isRemotePcToolName(resolvedName) || resolvedName.isEmpty()) {
            if (!activeAccount.isConfigured) return false
            val obj = runCatching { json.parseToJsonElement(msg.content) as? JsonObject }.getOrNull() ?: return false
            return pcSessionMatchesAccount(obj, activeAccount)
        }
        return !payloadHasMismatchedAccountTag(msg.content, activeAccount)
    }

    fun redactedCrossAccountToolContent(toolName: String): String = buildJsonObject {
        put("ok", false)
        put("redacted", true)
        put("code", "CROSS_ACCOUNT_REDACTED")
        put("tool", toolName.trim().ifEmpty { "pc_control" })
        put("error", "Remote PC output hidden because the active AgentHub account changed or signed out.")
    }.toString()

    fun pcSessionMatchesAccount(entry: JsonObject, activeAccount: AgentHubAccountScope): Boolean {
        if (!activeAccount.isConfigured) return false
        val savedOrigin = HttpOriginGuard.extractNormalizedOrigin(entry[PC_SESSION_ORIGIN_KEY].strOrNull())
        val savedFp = entry[PC_SESSION_AUTH_FP_KEY].strOrNull()?.trim().orEmpty()
        return savedOrigin.isNotEmpty() && savedOrigin == activeAccount.origin &&
            savedFp.isNotEmpty() && savedFp == activeAccount.authFingerprint
    }

    fun filterPcSessionsForAccount(
        pcSessions: List<JsonObject>,
        activeAccount: AgentHubAccountScope?,
    ): List<JsonObject> {
        if (activeAccount == null) return pcSessions
        if (!activeAccount.isConfigured) return emptyList()
        return pcSessions.filter { pcSessionMatchesAccount(it, activeAccount) }
    }

    fun tagPcControlOutputForAccount(rawJson: String, account: AgentHubAccountScope?): String {
        if (account == null || !account.isConfigured) return rawJson
        val parsed = runCatching { json.parseToJsonElement(rawJson) }.getOrNull() ?: return rawJson
        return when (parsed) {
            is JsonObject -> buildJsonObject {
                for ((k, v) in parsed) put(k, v)
                put(PC_SESSION_ORIGIN_KEY, account.origin)
                put(PC_SESSION_AUTH_FP_KEY, account.authFingerprint)
            }.toString()
            is JsonArray -> buildJsonObject {
                put("devices", parsed)
                put(PC_SESSION_ORIGIN_KEY, account.origin)
                put(PC_SESSION_AUTH_FP_KEY, account.authFingerprint)
            }.toString()
            else -> rawJson
        }
    }

    private fun isUnresolvedCommandStatus(status: String?): Boolean =
        status.isNullOrBlank() || status.lowercase(Locale.US) in UNRESOLVED_COMMAND_STATUSES

    private fun resolveCarryoverState(
        incomingState: String?,
        prevState: String?,
        incomingCommandId: String?,
        prevCommandId: String?,
        incomingStatus: String?,
    ): String? {
        if (incomingState != null) return incomingState
        if (prevState == null) return null
        val isNewCommand = incomingCommandId != null && incomingCommandId != prevCommandId
        val hasActiveStatus = incomingStatus != null && incomingStatus.lowercase(Locale.US) in ACTIVE_COMMAND_STATUSES
        if ((isNewCommand || hasActiveStatus) && !prevState.equals("running", ignoreCase = true)) {
            return null
        }
        return prevState
    }

    private fun isPrioritySession(state: PcSessionMergeState): Boolean {
        val stateLower = state.state?.lowercase(Locale.US)
        val statusLower = state.status?.lowercase(Locale.US)
        return (state.commandId != null && isUnresolvedCommandStatus(state.status)) ||
            stateLower == "running" ||
            (statusLower != null && statusLower in PRIORITY_ACTIVE_STATUSES &&
                (stateLower == null || stateLower !in TERMINAL_SESSION_STATES)) ||
            state.hasMore
    }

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

    private fun parsePcControlObject(
        msg: SecureConfigStore.StoredSessionMessage,
        activeAccount: AgentHubAccountScope? = null,
        toolCallNames: Map<String, String> = emptyMap(),
    ): ParsedPcControlPayload? {
        if (!SessionStoreSupport.isToolRole(msg.role)) return null
        if (!resolveStoredToolName(msg, toolCallNames).equals("pc_control", ignoreCase = true)) return null
        val root = runCatching { json.parseToJsonElement(msg.content) as? JsonObject }.getOrNull() ?: return null
        if (activeAccount != null && !pcSessionMatchesAccount(root, activeAccount)) return null
        val data = (root["data"] as? JsonObject) ?: root
        val runner = data["runnerId"].strOrNull()?.trim().orEmpty()
        val hub = data["hubSessionId"].strOrNull()?.trim().orEmpty()
        val cursor = data["cursor"].nonNegativeLongOrNull() ?: return null
        if (runner.isEmpty() || hub.isEmpty()) return null
        return ParsedPcControlPayload(root = root, data = data, runnerId = runner, hubSessionId = hub, cursor = cursor)
    }

    fun hasFoldablePcControl(
        messages: List<SecureConfigStore.StoredSessionMessage>,
        fromIndex: Int,
        toIndex: Int,
        activeAccount: AgentHubAccountScope? = null,
        toolCallNames: Map<String, String>? = null,
    ): Boolean {
        val safeFrom = fromIndex.coerceAtLeast(0)
        val safeTo = toIndex.coerceAtMost(messages.size)
        if (safeFrom >= safeTo) return false
        val resolvedToolCallNames = toolCallNames ?: buildToolCallNameIndex(messages)
        for (i in safeFrom until safeTo) {
            if (parsePcControlObject(messages[i], activeAccount, resolvedToolCallNames) != null) return true
        }
        return false
    }

    fun mergePcSessions(
        seed: List<JsonObject>,
        messages: List<SecureConfigStore.StoredSessionMessage>,
        cap: Int = MAX_RETAINED_PC_SESSIONS,
        activeAccount: AgentHubAccountScope? = null,
        toolCallNames: Map<String, String>? = null,
    ): MergeResult {
        val sessionMap = LinkedHashMap<Pair<String, String>, PcSessionMergeState>()
        for (saved in filterPcSessionsForAccount(seed, activeAccount)) {
            val runner = saved["runnerId"].strOrNull()?.trim().orEmpty()
            val hub = saved["hubSessionId"].strOrNull()?.trim().orEmpty()
            val cursor = (saved["after"] ?: saved["cursor"]).nonNegativeLongOrNull() ?: continue
            if (runner.isEmpty() || hub.isEmpty()) continue
            val key = runner to hub
            sessionMap.remove(key)
            sessionMap[key] = PcSessionMergeState(
                runnerId = runner,
                hubSessionId = hub,
                workspaceId = saved["workspaceId"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() },
                cursor = cursor,
                commandId = saved["commandId"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() },
                status = saved["status"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() },
                state = saved["state"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() },
                code = saved["code"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() },
                hasMore = saved["has_more"].isStrictJsonTrue(),
                agentHubOrigin = saved[PC_SESSION_ORIGIN_KEY].strOrNull()?.trim()?.takeIf { it.isNotEmpty() },
                agentHubAuthFingerprint = saved[PC_SESSION_AUTH_FP_KEY].strOrNull()?.trim()?.takeIf { it.isNotEmpty() },
            )
        }

        val resolvedToolCallNames = toolCallNames ?: buildToolCallNameIndex(messages)
        var sawPcControl = false
        for (entry in messages) {
            val parsed = parsePcControlObject(entry, activeAccount, resolvedToolCallNames) ?: continue
            val root = parsed.root
            val page = parsed.data
            val runner = parsed.runnerId
            val hub = parsed.hubSessionId
            val rawCursor = parsed.cursor
            sawPcControl = true

            val key = runner to hub
            val prev = sessionMap[key]
            val isReset = page["reset"].isStrictJsonTrue()
            val cursor = if (prev != null && !isReset) maxOf(prev.cursor, rawCursor) else rawCursor
            val isLocal = page["local"].isStrictJsonTrue()
            val hasMore = page["has_more"].isStrictJsonTrue()
            val incomingWorkspaceId = page["workspaceId"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: root["workspaceId"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            val incomingCommandId = page["commandId"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            val incomingStatus = page["status"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            val incomingState = page["state"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            val incomingCode = page["code"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: root["code"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            val incomingOrigin = root[PC_SESSION_ORIGIN_KEY].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: page[PC_SESSION_ORIGIN_KEY].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            val incomingFp = root[PC_SESSION_AUTH_FP_KEY].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: page[PC_SESSION_AUTH_FP_KEY].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }

            val mergedCommandId: String?
            val mergedStatus: String?
            val mergedCode: String?
            when {
                incomingCommandId != null -> {
                    val sameCmd = prev != null && prev.commandId == incomingCommandId
                    mergedStatus = incomingStatus ?: if (sameCmd) prev.status else null
                    mergedCode = incomingCode ?: if (sameCmd && incomingStatus == null) prev.code else null
                    mergedCommandId = if (isLocal && !isUnresolvedCommandStatus(mergedStatus)) null else incomingCommandId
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
                workspaceId = incomingWorkspaceId ?: prev?.workspaceId,
                cursor = cursor,
                commandId = mergedCommandId,
                status = mergedStatus,
                state = resolveCarryoverState(incomingState, prev?.state, incomingCommandId, prev?.commandId, incomingStatus),
                code = mergedCode,
                hasMore = hasMore,
                agentHubOrigin = incomingOrigin ?: prev?.agentHubOrigin,
                agentHubAuthFingerprint = incomingFp ?: prev?.agentHubAuthFingerprint,
            )
        }

        val retained = selectRetainedSessions(sessionMap.values.toList(), cap).map { s ->
            buildJsonObject {
                put("runnerId", s.runnerId)
                put("hubSessionId", s.hubSessionId)
                s.workspaceId?.let { put("workspaceId", it) }
                put("after", s.cursor)
                s.commandId?.let { put("commandId", it) }
                s.status?.let { put("status", it) }
                s.state?.let { put("state", it) }
                s.code?.let { put("code", it) }
                if (s.hasMore) put("has_more", true)
                val outOrigin = if (activeAccount != null && activeAccount.isConfigured) activeAccount.origin else s.agentHubOrigin
                val outFp = if (activeAccount != null && activeAccount.isConfigured) activeAccount.authFingerprint else s.agentHubAuthFingerprint
                if (!outOrigin.isNullOrEmpty() && !outFp.isNullOrEmpty()) {
                    put(PC_SESSION_ORIGIN_KEY, outOrigin)
                    put(PC_SESSION_AUTH_FP_KEY, outFp)
                }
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
        activeAccount: AgentHubAccountScope? = null,
    ): SecureConfigStore.StoredSessionMessage {
        val prevCtx = existingAnchor?.checkpointContext
        val dropped = messages.subList(droppedFrom.coerceAtLeast(0), droppedTo.coerceAtMost(messages.size))
        val toolCallNames = buildToolCallNameIndex(messages)
        val merged = mergePcSessions(
            prevCtx?.pcSessions.orEmpty(),
            dropped,
            activeAccount = activeAccount,
            toolCallNames = toolCallNames,
        )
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
