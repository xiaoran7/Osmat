package dev.tanner.osmat.keepalive

import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.PcSessionContextSupport.isStrictJsonTrue
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Locale

/**
 * Pure staging and commit helpers for on-device context compaction.
 * Builds a [StagedCompaction] projection without mutating live conversation or persistence queues
 * until [commitStagedCompaction] succeeds, keeping [OnDeviceAgentHelpers] and [OnDeviceAgentRunner]
 * well below the 800-line file cap.
 *
 * Author: Tanner
 */
internal object OnDeviceCompactionSupport {

    private const val FOLD_TOOL_RESULT_CHAR_THRESHOLD = 240
    private const val FAILED_TOOL_FOLD_HEAD_CHARS = 120
    private const val FAILED_TOOL_FOLD_TAIL_CHARS = 120
    private const val FOLD_FOCUS_MAX_CHARS = 140
    private const val FOLDED_TOOL_RESULT_PREFIX = "[Folded "
    private const val MAX_SAFE_CURSOR = 9_007_199_254_740_991L
    private const val CHECKPOINT_HEADER = "[Context Checkpoint Summary]\n"
    const val PC_SESSION_CHECKPOINT_LINE_PREFIX = "pc_control read_session: "

    private val json = Json { ignoreUnknownKeys = true }

    private fun JsonElement?.trimmedStrOrNull(): String? {
        val prim = this as? JsonPrimitive ?: return null
        return if (prim.isString) prim.content.trim().takeIf { it.isNotEmpty() } else null
    }

    private fun JsonElement?.strictBooleanOrNull(): Boolean? {
        val prim = this as? JsonPrimitive ?: return null
        if (prim.isString) return null
        return when (prim.content) {
            "true" -> true
            "false" -> false
            else -> null
        }
    }

    private fun JsonElement?.strictCursorOrNull(): Long? {
        val prim = this as? JsonPrimitive ?: return null
        if (prim.isString) return null
        return prim.content.toLongOrNull()?.takeIf { it in 0L..MAX_SAFE_CURSOR }
    }

    private fun isAlreadyFoldedContent(raw: String): Boolean {
        if (raw.startsWith(FOLDED_TOOL_RESULT_PREFIX)) return true
        val trimmed = raw.trimStart()
        if (!trimmed.startsWith("{") || !trimmed.contains("\"folded\"")) return false
        val obj = runCatching { json.parseToJsonElement(trimmed) as? JsonObject }.getOrNull() ?: return false
        return obj["folded"].isStrictJsonTrue()
    }

    private fun isStructuredFoldTool(toolName: String): Boolean =
        PcSessionContextSupport.isRemotePcToolName(toolName) ||
            PcSessionContextSupport.isContextCheckpointToolName(toolName)

    private fun extractAccountTags(obj: JsonObject, data: JsonObject): Pair<String?, String?> {
        val origin = obj[PcSessionContextSupport.PC_SESSION_ORIGIN_KEY].trimmedStrOrNull()
            ?: data[PcSessionContextSupport.PC_SESSION_ORIGIN_KEY].trimmedStrOrNull()
        val authFp = obj[PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY].trimmedStrOrNull()
            ?: data[PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY].trimmedStrOrNull()
        return origin to authFp
    }

    private fun formatStructuredFoldedJson(
        toolName: String,
        raw: String,
        isError: Boolean,
        foldOnly: Boolean,
        foldFocusNote: String,
        hasImages: Boolean,
    ): String? {
        val normalizedTool = toolName.trim().lowercase(Locale.US)
        val parsed = runCatching { json.parseToJsonElement(raw) }.getOrNull()
        var origin: String? = null
        var authFp: String? = null
        var pcRoot: JsonObject? = null
        var pcData: JsonObject? = null

        when (parsed) {
            is JsonObject -> {
                val data = parsed["data"] as? JsonObject ?: parsed
                val tags = extractAccountTags(parsed, data)
                origin = tags.first
                authFp = tags.second
                if (normalizedTool == "pc_control") {
                    pcRoot = parsed
                    pcData = data
                }
            }
            is JsonArray -> {
                val scopes = LinkedHashSet<Pair<String, String>>()
                for (elem in parsed) {
                    val item = elem as? JsonObject ?: continue
                    val hasOriginKey = PcSessionContextSupport.PC_SESSION_ORIGIN_KEY in item
                    val hasFpKey = PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY in item
                    if (!hasOriginKey && !hasFpKey) continue
                    val itemOrigin = item[PcSessionContextSupport.PC_SESSION_ORIGIN_KEY].trimmedStrOrNull()
                    val itemFp = item[PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY].trimmedStrOrNull()
                    if (itemOrigin == null || itemFp == null) return null
                    scopes.add(itemOrigin to itemFp)
                }
                if (scopes.size > 1) return null
                scopes.singleOrNull()?.let { (o, fp) ->
                    origin = o
                    authFp = fp
                }
            }
            else -> Unit
        }

        val folded = buildJsonObject {
            put("folded", true)
            put("tool", normalizedTool)
            put("originalChars", raw.length)
            if (isError) put("failed", true)
            if (!isError && foldOnly && foldFocusNote.isNotEmpty()) put("note", foldFocusNote)
            if (pcRoot != null && pcData != null) {
                val runnerId = pcData["runnerId"].trimmedStrOrNull()
                val hubSessionId = pcData["hubSessionId"].trimmedStrOrNull()
                val cursor = pcData["cursor"].strictCursorOrNull()
                val commandId = pcData["commandId"].trimmedStrOrNull()
                val status = pcData["status"].trimmedStrOrNull()
                val state = pcData["state"].trimmedStrOrNull()
                val code = pcData["code"].trimmedStrOrNull() ?: pcRoot["code"].trimmedStrOrNull()
                if (runnerId != null && hubSessionId != null && cursor != null) {
                    put("runnerId", runnerId)
                    put("hubSessionId", hubSessionId)
                    put("cursor", cursor)
                    commandId?.let { put("commandId", it) }
                    status?.let { put("status", it) }
                    state?.let { put("state", it) }
                    code?.let { put("code", it) }
                    pcData["has_more"].strictBooleanOrNull()?.let { put("has_more", it) }
                    if (pcData["reset"].isStrictJsonTrue()) put("reset", true)
                    if (pcData["local"].isStrictJsonTrue()) put("local", true)
                } else {
                    runnerId?.let { put("runnerId", it) }
                    hubSessionId?.let { put("hubSessionId", it) }
                    commandId?.let { put("commandId", it) }
                    status?.let { put("status", it) }
                    state?.let { put("state", it) }
                    code?.let { put("code", it) }
                }
            }
            origin?.let { put(PcSessionContextSupport.PC_SESSION_ORIGIN_KEY, it) }
            authFp?.let { put(PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY, it) }
        }.toString()

        return if (hasImages || folded.length < raw.length) folded else null
    }

    private fun formatFoldedToolResult(
        msg: PhoneDirectWireClient.AgentMessage.ToolResult,
        allowFailed: Boolean,
        foldOnly: Boolean,
        foldFocusNote: String,
    ): String? {
        val hasImages = msg.images.isNotEmpty()
        val raw = msg.content
        if (!hasImages && isAlreadyFoldedContent(raw)) return null
        val structured = isStructuredFoldTool(msg.toolName)
        if (!msg.isError) {
            if (!hasImages && raw.length <= FOLD_TOOL_RESULT_CHAR_THRESHOLD) return null
            if (structured) {
                return formatStructuredFoldedJson(
                    toolName = msg.toolName,
                    raw = raw,
                    isError = false,
                    foldOnly = foldOnly,
                    foldFocusNote = foldFocusNote,
                    hasImages = hasImages,
                )
            }
            val folded = if (foldOnly && foldFocusNote.isNotEmpty()) {
                "[Folded ${msg.toolName}, ${raw.length} chars: $foldFocusNote]"
            } else {
                "[Folded ${msg.toolName}, ${raw.length} chars]"
            }
            return if (hasImages || folded.length < raw.length) folded else null
        }
        if (!allowFailed) return null
        if (structured) {
            return formatStructuredFoldedJson(
                toolName = msg.toolName,
                raw = raw,
                isError = true,
                foldOnly = foldOnly,
                foldFocusNote = foldFocusNote,
                hasImages = hasImages,
            )
        }
        if (raw.length > FAILED_TOOL_FOLD_HEAD_CHARS + FAILED_TOOL_FOLD_TAIL_CHARS) {
            val omitted = raw.length - FAILED_TOOL_FOLD_HEAD_CHARS - FAILED_TOOL_FOLD_TAIL_CHARS
            val head = raw.take(FAILED_TOOL_FOLD_HEAD_CHARS).trimEnd()
            val tail = raw.takeLast(FAILED_TOOL_FOLD_TAIL_CHARS).trimStart()
            val folded = "[Folded failed tool_result]\n$head\n...[$omitted chars omitted; use context_checkpoint recall for full output]...\n$tail"
            if (folded.length < raw.length) return folded
        }
        if (!hasImages) return null
        return if (raw.isNotEmpty()) {
            "$raw\n[Images omitted by context_checkpoint; use context_checkpoint recall for full output]"
        } else {
            "[Folded failed tool_result: images omitted; use context_checkpoint recall for full output]"
        }
    }

    data class StagedCompaction(
        val projected: List<PhoneDirectWireClient.AgentMessage>,
        val tokensBefore: Int,
        val tokensAfter: Int,
        val summary: String,
        val keepRecentTurns: Int,
        val foldOnly: Boolean,
        val foldAllKeptToolResults: Boolean = false,
        val foldedCount: Int,
        val checkpointContext: SecureConfigStore.StoredContext?,
    ) {
        val canCommit: Boolean
            get() = (!foldOnly || foldedCount > 0) && tokensAfter < tokensBefore

        fun toOutcome(compacted: Boolean): OnDeviceAgentHelpers.CompactionOutcome =
            OnDeviceAgentHelpers.CompactionOutcome(
                compacted = compacted,
                tokensBefore = tokensBefore,
                tokensAfter = if (compacted) tokensAfter else tokensBefore,
                summary = summary,
            )
    }

    fun stageCompaction(
        systemPrompt: String,
        messages: List<PhoneDirectWireClient.AgentMessage>,
        preserveRecentTurns: Int = 2,
        aggressive: Boolean = false,
        focus: String = "",
        replay: Boolean = false,
        protocol: PhoneDirectWireClient.WireProtocol? = null,
        context: SecureConfigStore.StoredContext? = null,
        activeAgentHubAccount: AgentHubAccountScope? = null,
        overflowRecovery: Boolean = false,
    ): StagedCompaction {
        val tokensBefore = OnDeviceAgentHelpers.estimateConversationTokens(systemPrompt, messages, protocol)
        val foldOnly = !aggressive
        val trimmedFocus = focus.trim()
        val foldFocusNote = trimmedFocus.take(FOLD_FOCUS_MAX_CHARS)
        val priorCheckpoint = (messages.firstOrNull() as? PhoneDirectWireClient.AgentMessage.User)
            ?.takeIf { it.checkpointSummary != null }
        val previous = priorCheckpoint?.checkpointSummary
        val history = if (priorCheckpoint == null) messages else messages.drop(1)
        val users = history.indices.filter { history[it] is PhoneDirectWireClient.AgentMessage.User }
        val assistants = history.indices.filter { history[it] is PhoneDirectWireClient.AgentMessage.Assistant }
        val latest = assistants.lastOrNull()
        val lastBatch = latest?.let { history[it] as PhoneDirectWireClient.AgentMessage.Assistant }
        val protectedStart = assistants.getOrNull(assistants.size - preserveRecentTurns) ?: 0
        val userCut = users.getOrNull(users.size - preserveRecentTurns)
        // A steer can follow tool results that have not reached the model yet.
        fun resolveCut(requestedCut: Int): Int =
            if (latest != null && latest < requestedCut && !lastBatch?.toolCalls.isNullOrEmpty()) {
                minOf(protectedStart, latest)
            } else {
                requestedCut
            }

        fun stageForCut(requestedCut: Int, foldAllKeptToolResults: Boolean): StagedCompaction {
            val cut = resolveCut(requestedCut)
            val summary = when {
                foldOnly -> trimmedFocus
                replay -> focus.ifBlank { if (cut > 0) "Earlier turns compacted." else "" }
                else -> buildString {
                    previous?.takeLast(1200)?.let { appendLine(it) }
                    history.take(cut).mapNotNull {
                        when (it) {
                            is PhoneDirectWireClient.AgentMessage.User ->
                                if (it.content.take(220) == context?.initialRequest) null else "user: ${it.content.take(180)}"
                            is PhoneDirectWireClient.AgentMessage.Assistant ->
                                it.content.takeIf(String::isNotBlank)?.let { text -> "assistant: ${text.take(180)}" }
                            else -> null
                        }
                    }.takeLast(6).forEach { appendLine(it) }
                    append(focus)
                }.trim().ifBlank { if (cut > 0) "Earlier turns compacted." else "" }
            }
            val projected = ArrayList<PhoneDirectWireClient.AgentMessage>()
            if (foldOnly) {
                if (priorCheckpoint != null) projected.add(priorCheckpoint)
            } else if (summary.isNotBlank()) {
                val content = buildString {
                    append(CHECKPOINT_HEADER)
                    context?.initialRequest?.takeIf { it.isNotBlank() }?.let { appendLine("Initial request: $it") }
                    PcSessionContextSupport.filterPcSessionsForAccount(context?.pcSessions.orEmpty(), activeAgentHubAccount)
                        .forEach { appendLine("$PC_SESSION_CHECKPOINT_LINE_PREFIX$it") }
                    append(summary)
                }
                projected.add(PhoneDirectWireClient.AgentMessage.User(content, checkpointSummary = summary))
            }
            val foldLimit = if (foldAllKeptToolResults) history.size else protectedStart
            var foldedCount = 0
            for (i in cut until history.size) {
                val msg = history[i]
                val folded = if (i < foldLimit && msg is PhoneDirectWireClient.AgentMessage.ToolResult) {
                    formatFoldedToolResult(
                        msg = msg,
                        allowFailed = foldAllKeptToolResults,
                        foldOnly = foldOnly,
                        foldFocusNote = foldFocusNote,
                    )
                } else {
                    null
                }
                if (folded != null && msg is PhoneDirectWireClient.AgentMessage.ToolResult) {
                    foldedCount += 1
                    projected.add(msg.copy(content = folded, images = emptyList()))
                } else {
                    projected.add(msg)
                }
            }
            val tokensAfter = OnDeviceAgentHelpers.estimateConversationTokens(systemPrompt, projected, protocol)
            return StagedCompaction(
                projected = projected,
                tokensBefore = tokensBefore,
                tokensAfter = tokensAfter,
                summary = summary,
                keepRecentTurns = preserveRecentTurns,
                foldOnly = foldOnly,
                foldAllKeptToolResults = foldAllKeptToolResults,
                foldedCount = foldedCount,
                checkpointContext = context,
            )
        }

        val primaryRequestedCut = when {
            foldOnly -> 0
            userCut != null && userCut > 0 -> userCut
            assistants.size > preserveRecentTurns -> protectedStart
            else -> 0
        }
        var candidateCut = primaryRequestedCut
        var staged = stageForCut(primaryRequestedCut, foldAllKeptToolResults = false)
        if (aggressive && staged.tokensAfter >= staged.tokensBefore) {
            val primaryResolvedCut = resolveCut(primaryRequestedCut)
            if (assistants.size > preserveRecentTurns && protectedStart > primaryResolvedCut) {
                candidateCut = protectedStart
                staged = stageForCut(protectedStart, foldAllKeptToolResults = false)
            }
        }
        if (overflowRecovery && aggressive) {
            staged = stageForCut(candidateCut, foldAllKeptToolResults = true)
        }
        return staged
    }

    fun canCommitStagedCompaction(
        staged: StagedCompaction,
        isCancelled: () -> Boolean = { false },
    ): Boolean = !isCancelled() && staged.canCommit

    fun commitStagedCompaction(
        staged: StagedCompaction,
        conversation: MutableList<PhoneDirectWireClient.AgentMessage>,
        pendingPersist: MutableList<SecureConfigStore.StoredSessionMessage>,
        entryId: String,
        systemPrompt: String,
        isCancelled: () -> Boolean = { false },
    ): OnDeviceAgentHelpers.CompactionOutcome? {
        if (!canCommitStagedCompaction(staged, isCancelled)) return null
        conversation.clear()
        conversation.addAll(staged.projected)
        pendingPersist.add(
            SecureConfigStore.StoredSessionMessage(
                role = "compaction",
                content = staged.summary,
                entryId = entryId,
                keepRecentTurns = staged.keepRecentTurns,
                foldOnly = staged.foldOnly,
                foldAllKeptToolResults = staged.foldAllKeptToolResults,
                checkpointContext = staged.checkpointContext,
                retainedTokens = (staged.tokensAfter - systemPrompt.length / 4).coerceAtLeast(0),
            ),
        )
        return staged.toOutcome(compacted = true)
    }

    fun compactConversation(
        systemPrompt: String,
        messages: MutableList<PhoneDirectWireClient.AgentMessage>,
        preserveRecentTurns: Int = 2,
        aggressive: Boolean = false,
        focus: String = "",
        replay: Boolean = false,
        onlyIfSmaller: Boolean = false,
        protocol: PhoneDirectWireClient.WireProtocol? = null,
        context: SecureConfigStore.StoredContext? = null,
        activeAgentHubAccount: AgentHubAccountScope? = null,
        overflowRecovery: Boolean = false,
    ): OnDeviceAgentHelpers.CompactionOutcome {
        val staged = stageCompaction(
            systemPrompt = systemPrompt,
            messages = messages,
            preserveRecentTurns = preserveRecentTurns,
            aggressive = aggressive,
            focus = focus,
            replay = replay,
            protocol = protocol,
            context = context,
            activeAgentHubAccount = activeAgentHubAccount,
            overflowRecovery = overflowRecovery,
        )
        if (onlyIfSmaller && !staged.canCommit) return staged.toOutcome(compacted = false)
        messages.clear()
        messages.addAll(staged.projected)
        return staged.toOutcome(compacted = true)
    }
}
