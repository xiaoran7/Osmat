package dev.tanner.osmat.keepalive

import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentTokenUsage
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentToolCall
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentToolSpec
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore.StoredContext
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private val PC_CONTROL_PERSIST_KEYS = listOf(
    "ok", "runnerId", "hubSessionId", "cursor", "reset", "has_more", "commandId", "status", "state", "code", "local",
    PcSessionContextSupport.PC_SESSION_ORIGIN_KEY, PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY,
)
private val REPLY_PREVIEW_TEXT_KEYS = listOf("text", "content", "message")
private val MEMORY_MANAGE_TOOL_RE = Regex("^(?:extra__)?memory_manage(?:__[a-z0-9_-]+)?$", RegexOption.IGNORE_CASE)
private val TOOL_SEARCH_SEP_RE = Regex("[^\\p{L}\\p{N}]+")

private fun tokenizeSearchText(text: String): List<String> =
    text.lowercase().split(TOOL_SEARCH_SEP_RE).filter { it.isNotEmpty() }

internal fun isMemoryManageToolName(toolName: String?): Boolean {
    val clean = toolName?.trim().orEmpty()
    return clean.isNotEmpty() && MEMORY_MANAGE_TOOL_RE.matches(clean)
}

private fun buildTruncatedFirstReplyPayload(
    first: JsonElement,
    maxChars: Int,
    render: (JsonElement) -> String,
): String? {
    fun binarySearchFit(raw: String, wrap: (String) -> JsonElement): String? {
        var low = 0
        var high = raw.length
        var best: String? = null
        while (low <= high) {
            val mid = (low + high) ushr 1
            val candidate = render(wrap(raw.take(mid)))
            if (candidate.length <= maxChars) {
                best = candidate
                low = mid + 1
            } else {
                high = mid - 1
            }
        }
        return best
    }

    if (first is JsonObject) {
        val textKey = REPLY_PREVIEW_TEXT_KEYS.firstOrNull { k ->
            val p = first[k] as? JsonPrimitive
            p != null && p.isString
        } ?: first.entries
            .filter { (_, v) -> v is JsonPrimitive && v.isString }
            .maxByOrNull { (_, v) -> (v as JsonPrimitive).content.length }
            ?.key
        if (textKey != null) {
            val rawText = (first[textKey] as JsonPrimitive).content
            val metaEntries = first.entries.filter { (k, v) ->
                k != textKey && v is JsonPrimitive && v.toString().length <= 128
            }
            val fitted = binarySearchFit(rawText) { prefix ->
                buildJsonObject {
                    for ((k, v) in metaEntries) put(k, v)
                    put(textKey, prefix)
                }
            }
            if (fitted != null) return fitted
        }
    }

    val rawFallback = if (first is JsonPrimitive && first.isString) first.content else first.toString()
    return binarySearchFit(rawFallback) { prefix -> JsonPrimitive(prefix) }
}

internal fun compactPcControlForPersistence(rawJson: String, maxChars: Int = 16_000): String {
    if (rawJson.length <= maxChars) return rawJson
    val obj = Json.parseObjectOrNull(rawJson) ?: return rawJson.take(maxChars)

    fun buildPayload(
        messageValue: String?,
        repliesSlice: List<JsonElement>?,
        replyTruncated: Boolean = false,
    ): String = buildJsonObject {
        for (key in PC_CONTROL_PERSIST_KEYS) obj[key]?.let { put(key, it) }
        if (messageValue != null) put("message", messageValue)
        put("truncated", true)
        if (replyTruncated) put("replyTruncated", true)
        val repliesArr = obj["replies"] as? JsonArray
        if (repliesArr != null) {
            put("replyCount", repliesArr.size)
            if (repliesSlice != null) {
                put("replies", buildJsonArray { repliesSlice.forEach { add(it) } })
            }
        }
    }.toString()

    val rawMessage = obj["message"].strOrNull()
    val repliesArr = obj["replies"] as? JsonArray
    val baseNoMsg = buildPayload(null, null)
    val msgBudget = (maxChars - baseNoMsg.length - 64).coerceAtLeast(0)
    val boundedMessage = rawMessage?.take(minOf(rawMessage.length, msgBudget, 512))?.takeIf { it.isNotEmpty() }
    val effectiveMessage = boundedMessage?.takeIf { buildPayload(it, null).length <= maxChars }

    if (repliesArr != null && repliesArr.isNotEmpty()) {
        val emptyRepliesPayload = buildPayload(effectiveMessage, emptyList())
        if (emptyRepliesPayload.length <= maxChars) {
            var currentLen = emptyRepliesPayload.length
            val kept = ArrayList<JsonElement>()
            for (item in repliesArr) {
                val itemLen = item.toString().length
                val delta = if (kept.isEmpty()) itemLen else itemLen + 1
                if (currentLen + delta > maxChars) break
                kept.add(item)
                currentLen += delta
            }
            if (kept.isNotEmpty()) {
                val withReplies = buildPayload(effectiveMessage, kept)
                if (withReplies.length <= maxChars) return withReplies
            } else {
                val preview = buildTruncatedFirstReplyPayload(repliesArr[0], maxChars) { previewElem ->
                    buildPayload(effectiveMessage, listOf(previewElem), replyTruncated = true)
                }
                if (preview != null) return preview
                return emptyRepliesPayload
            }
        }
    }

    return if (effectiveMessage != null) buildPayload(effectiveMessage, null) else baseNoMsg
}

internal fun sessionContext(
    history: List<StoredSessionMessage>,
    activeAccount: AgentHubAccountScope? = null,
): StoredContext {
    val last = history.indexOfLast { it.role == "compaction" && it.checkpointContext != null }
    val previous = history.getOrNull(last)?.checkpointContext
    val first = previous?.initialRequest?.takeIf { it.isNotEmpty() }
        ?: history.firstOrNull { it.role == "user" }?.content?.take(220).orEmpty()
    val tools = previous?.tools.orEmpty().toMutableSet()
    val tail = if (last + 1 < history.size) history.subList(last + 1, history.size) else emptyList()

    for (entry in tail) {
        if (entry.role != "tool" && entry.role != "tool_result") continue
        if (entry.toolName == "tool_search" && !entry.isError) {
            val result = Json.parseObjectOrNull(entry.content)
            result?.get("activated").arrOrNull()?.mapNotNullTo(tools) { it.strOrNull() }
        }
    }

    val mergedPc = PcSessionContextSupport.mergePcSessions(
        previous?.pcSessions.orEmpty(),
        tail,
        activeAccount = activeAccount,
    )
    if (mergedPc.sawPcControl) tools.add("pc_control")
    return StoredContext(first, tools.toList(), mergedPc.sessions)
}

internal class OnDeviceContextTools(
    catalog: List<AgentToolSpec>,
    minimal: Boolean,
    private val keepRecentTurns: Int,
    planMode: Boolean = false,
) {
    private val catalog: List<AgentToolSpec> =
        if (planMode) catalog.filter { it.name in OnDeviceToolCatalog.PLAN_MODE_CATALOG_TOOLS } else catalog
    private val core = setOf("read_file", "write_file", "edit_file", "exec_shell", "phone_screen_launch",
        "phone_screen_observe", "phone_screen_act", "memory_manage", "tool_search", "context_checkpoint")
    val active = this.catalog.filterTo(mutableListOf()) { !minimal || it.name in core || (planMode && it.name == "todo_write") }
    private fun activate(query: String): List<AgentToolSpec> {
        val trimmed = query.trim()
        val matched = when {
            trimmed == "*" -> catalog
            trimmed.startsWith("select:", ignoreCase = true) -> {
                val requested = trimmed.substring(7)
                    .split(',')
                    .map { it.trim().lowercase() }
                    .filter { it.isNotEmpty() }
                    .toSet()
                if (requested.isEmpty()) emptyList()
                else catalog.filter { it.name.lowercase() in requested }
            }
            else -> {
                val queryTokens = tokenizeSearchText(trimmed)
                if (queryTokens.isEmpty()) {
                    emptyList()
                } else {
                    catalog.filter { tool ->
                        if (tool.name.contains(trimmed, ignoreCase = true)) return@filter true
                        val haystackTokens = tokenizeSearchText("${tool.name} ${tool.description}")
                        queryTokens.all { token -> haystackTokens.any { it.contains(token) } }
                    }
                }
            }
        }
        active.addAll(matched.filterNot { it in active })
        return matched
    }

    fun restoreTools(names: List<String>) {
        for (name in names) {
            val tool = catalog.firstOrNull { it.name == name } ?: continue
            if (tool !in active) active.add(tool)
        }
    }

    data class Checkpoint(val summary: String, val keep: Int, val foldOnly: Boolean)
    var pending: Checkpoint? = null

    fun execute(
        call: AgentToolCall,
        estimatedTokens: Int,
        contextWindow: Int,
        usage: AgentTokenUsage?,
        activeAgentHubAccount: AgentHubAccountScope? = null,
        history: () -> List<StoredSessionMessage>,
    ): Triple<String, Boolean, String> {
        fun failure(reason: String) = Triple("failed", false, buildJsonObject { put("error", reason) }.toString())
        val args = call.arguments
        val query = args["query"].strOrNull()?.trim().orEmpty()
        val result = when {
            call.name == "tool_search" -> {
                if (query.isBlank()) return failure("query required")
                val matched = activate(query)
                buildJsonObject {
                    put("activated", buildJsonArray { matched.forEach { add(JsonPrimitive(it.name)) } })
                    put("available", buildJsonArray { catalog.filterNot { it in active }.forEach { add(JsonPrimitive(it.name)) } })
                }
            }
            else -> when (val action = args["action"].strOrNull()) {
                "inspect" -> buildJsonObject {
                    val reportedUsage = usage?.takeIf { OnDeviceAgentEventSupport.hasUsageMetrics(it) }
                    put("estimatedTokens", estimatedTokens)
                    put("window", contextWindow)
                    put("usageReported", reportedUsage != null)
                    if (reportedUsage != null) {
                        OnDeviceAgentEventSupport.resolveReportedPromptTokens(reportedUsage)?.let {
                            put("reportedPromptTokens", it)
                        }
                        if ((reportedUsage.cacheInputTokens ?: 0) > 0) {
                            reportedUsage.cacheInputTokens?.let { put("cacheInputTokens", it) }
                            reportedUsage.cacheReadTokens?.let { put("cacheReadTokens", it) }
                            reportedUsage.cacheWriteTokens?.takeIf { it > 0 }?.let { put("cacheWriteTokens", it) }
                        }
                    }
                }
                "recall" -> {
                    if (query.isEmpty()) return failure("query required")
                    val allHistory = history()
                    val toolCallNames = PcSessionContextSupport.buildToolCallNameIndex(allHistory)
                    buildJsonArray {
                        var matches = 0
                        for (entry in allHistory.asReversed()) {
                            val resolvedToolName = PcSessionContextSupport.resolveStoredToolName(entry, toolCallNames)
                            if (entry.role == "compaction" || resolvedToolName == "context_checkpoint" || isMemoryManageToolName(resolvedToolName)) continue
                            if (!PcSessionContextSupport.isToolMessageVisibleForAccount(entry, activeAgentHubAccount, toolCallNames)) continue
                            val at = entry.content.indexOf(query, ignoreCase = true)
                            if (at < 0) continue
                            val isToolEntry = SessionStoreSupport.isToolRole(entry.role)
                            val isRemotePcEntry = isToolEntry && PcSessionContextSupport.isRemotePcToolName(resolvedToolName)
                            val entryAccount = when {
                                isRemotePcEntry -> activeAgentHubAccount?.takeIf { it.isConfigured }
                                    ?: PcSessionContextSupport.extractAccountScopeFromJson(entry.content)
                                isToolEntry -> PcSessionContextSupport.extractAccountScopeFromJson(entry.content)
                                else -> null
                            }
                            add(buildJsonObject {
                                put("id", entry.entryId)
                                put("role", entry.role)
                                if (isToolEntry && resolvedToolName.isNotBlank()) {
                                    put("toolName", resolvedToolName)
                                }
                                if (entryAccount != null && entryAccount.isConfigured) {
                                    put(PcSessionContextSupport.PC_SESSION_ORIGIN_KEY, entryAccount.origin)
                                    put(PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY, entryAccount.authFingerprint)
                                }
                                put("text", entry.content.substring(maxOf(0, at - 120), minOf(entry.content.length, at + 360)))
                            })
                            if (++matches == 6) break
                        }
                    }
                }
                "fold_outputs", "handoff_phase" -> {
                    val summary = args["summary"].strOrNull()?.trim().orEmpty()
                    if (summary.isEmpty()) return failure("summary required")
                    val foldOnly = action == "fold_outputs"
                    val keep = if ("keepRecentTurns" in args) args["keepRecentTurns"].intOrNull() ?: 0
                        else if (foldOnly) 1 else keepRecentTurns
                    if (keep !in 1..20) return failure("keepRecentTurns must be an integer from 1 to 20")
                    if (pending != null) return failure("checkpoint_already_queued")
                    val notes = listOfNotNull(args["goal"].strOrNull(), summary) +
                        args["nextSteps"].arrOrNull().orEmpty().mapNotNull { it.strOrNull() }
                    pending = Checkpoint(notes.joinToString("\n"), keep, foldOnly)
                    buildJsonObject { put("queued", true) }
                }
                else -> return failure("Unknown context_checkpoint action")
            }
        }
        return Triple("completed", true, result.toString())
    }
}
