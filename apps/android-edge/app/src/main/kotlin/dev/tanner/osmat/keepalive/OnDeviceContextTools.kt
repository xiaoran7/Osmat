package dev.tanner.osmat.keepalive

import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentTokenUsage
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentToolCall
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentToolSpec
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredContext
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private val UNRESOLVED_COMMAND_STATUSES = setOf("queued", "indeterminate", "pending")
private val PC_CONTROL_PERSIST_KEYS = listOf("ok", "runnerId", "hubSessionId", "cursor", "commandId", "status", "state", "code", "local")
internal const val PC_SESSION_ORIGIN_KEY = "agentHubOrigin"
internal const val PC_SESSION_AUTH_FP_KEY = "agentHubAuthFingerprint"

internal data class AgentHubAccountScope(
    val origin: String,
    val authFingerprint: String,
) {
    val isConfigured: Boolean get() = origin.isNotEmpty() && authFingerprint.isNotEmpty()

    companion object {
        fun fromConfig(cfg: SecureConfigStore.AgentHubGatewayConfig): AgentHubAccountScope =
            AgentHubAccountScope(
                origin = HttpOriginGuard.normalizeOrigin(cfg.baseUrl),
                authFingerprint = SecureConfigStore.computeAgentHubAuthFingerprint(cfg.token, cfg.cookie),
            )
    }
}

internal fun pcSessionHasAccountTag(entry: JsonObject): Boolean =
    entry.containsKey(PC_SESSION_ORIGIN_KEY) || entry.containsKey(PC_SESSION_AUTH_FP_KEY)

internal fun pcSessionMatchesAccount(entry: JsonObject, activeAccount: AgentHubAccountScope): Boolean {
    if (!activeAccount.isConfigured) return false
    val savedOrigin = HttpOriginGuard.normalizeOrigin(entry[PC_SESSION_ORIGIN_KEY].strOrNull())
    val savedFp = entry[PC_SESSION_AUTH_FP_KEY].strOrNull()?.trim().orEmpty()
    return savedOrigin.isNotEmpty() && savedOrigin == activeAccount.origin &&
        savedFp.isNotEmpty() && savedFp == activeAccount.authFingerprint
}

internal fun filterPcSessionsForAccount(
    pcSessions: List<JsonObject>,
    activeAccount: AgentHubAccountScope?,
): List<JsonObject> {
    if (activeAccount == null) return pcSessions
    if (!activeAccount.isConfigured) return pcSessions.filterNot { pcSessionHasAccountTag(it) }
    return pcSessions.filter { pcSessionMatchesAccount(it, activeAccount) }
}

private fun isUnresolvedCommandStatus(status: String?): Boolean =
    status.isNullOrBlank() || status.lowercase() in UNRESOLVED_COMMAND_STATUSES

private data class PcSessionMergeState(
    val runnerId: String,
    val hubSessionId: String,
    val cursor: Long,
    val commandId: String? = null,
    val status: String? = null,
    val state: String? = null,
    val code: String? = null,
)

internal fun compactPcControlForPersistence(rawJson: String, maxChars: Int = 16_000): String {
    if (rawJson.length <= maxChars) return rawJson
    val obj = Json.parseObjectOrNull(rawJson) ?: return rawJson.take(maxChars)

    fun buildPayload(messageValue: String?, repliesSlice: List<JsonElement>?): String = buildJsonObject {
        for (key in PC_CONTROL_PERSIST_KEYS) obj[key]?.let { put(key, it) }
        if (messageValue != null) put("message", messageValue)
        put("truncated", true)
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
            val withReplies = if (kept.isEmpty()) emptyRepliesPayload else buildPayload(effectiveMessage, kept)
            if (withReplies.length <= maxChars) return withReplies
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
    val sessionMap = LinkedHashMap<Pair<String, String>, PcSessionMergeState>()

    for (saved in filterPcSessionsForAccount(previous?.pcSessions.orEmpty(), activeAccount)) {
        val runner = saved["runnerId"].strOrNull()?.trim().orEmpty()
        val hub = saved["hubSessionId"].strOrNull()?.trim().orEmpty()
        val cursor = (saved["after"] ?: saved["cursor"]).longOrNull() ?: continue
        if (runner.isEmpty() || hub.isEmpty() || cursor < 0L) continue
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

    for (i in last + 1 until history.size) {
        val entry = history[i]
        if (entry.role != "tool" && entry.role != "tool_result") continue
        if (entry.toolName == "tool_search" && !entry.isError) {
            val result = Json.parseObjectOrNull(entry.content)
            result?.get("activated").arrOrNull()?.mapNotNullTo(tools) { it.strOrNull() }
        }
        if (entry.toolName != "pc_control") continue
        val page = Json.parseObjectOrNull(entry.content) ?: continue
        if (activeAccount != null && pcSessionHasAccountTag(page)) {
            if (!activeAccount.isConfigured || !pcSessionMatchesAccount(page, activeAccount)) continue
        }
        val runner = page["runnerId"].strOrNull()?.trim().orEmpty()
        val hub = page["hubSessionId"].strOrNull()?.trim().orEmpty()
        val rawCursor = page["cursor"].longOrNull() ?: continue
        if (runner.isEmpty() || hub.isEmpty() || rawCursor < 0L) continue
        tools.add("pc_control")

        val key = runner to hub
        val prev = sessionMap[key]
        val cursor = if (prev != null) maxOf(prev.cursor, rawCursor) else rawCursor
        val isLocal = page["local"].boolOrNull() == true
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

    val sessions = sessionMap.values.toList().takeLast(3).map { s ->
        buildJsonObject {
            put("runnerId", s.runnerId)
            put("hubSessionId", s.hubSessionId)
            put("after", s.cursor)
            s.commandId?.let { put("commandId", it) }
            s.status?.let { put("status", it) }
            s.state?.let { put("state", it) }
            s.code?.let { put("code", it) }
            if (activeAccount != null && activeAccount.isConfigured) {
                put(PC_SESSION_ORIGIN_KEY, activeAccount.origin)
                put(PC_SESSION_AUTH_FP_KEY, activeAccount.authFingerprint)
            }
        }
    }
    return StoredContext(first, tools.toList(), sessions)
}

internal class OnDeviceContextTools(
    private val catalog: List<AgentToolSpec>,
    minimal: Boolean,
    private val keepRecentTurns: Int,
) {
    private val core = setOf("read_file", "write_file", "edit_file", "exec_shell", "phone_screen_launch",
        "phone_screen_observe", "phone_screen_act", "memory_manage", "tool_search", "context_checkpoint")
    val active = catalog.filterTo(mutableListOf()) { !minimal || it.name in core }
    private fun activate(query: String): List<AgentToolSpec> {
        val matched = catalog.filter { tool ->
            query == "*" || tool.name.contains(query, true) || tool.description.contains(query, true)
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
        usage: AgentTokenUsage,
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
                    put("estimatedTokens", estimatedTokens)
                    put("window", contextWindow)
                    if ((usage.cacheInputTokens ?: 0) > 0) {
                        usage.cacheInputTokens?.let { put("cacheInputTokens", it) }
                        usage.cacheReadTokens?.let { put("cacheReadTokens", it) }
                    }
                }
                "recall" -> {
                    if (query.isEmpty()) return failure("query required")
                    buildJsonArray {
                        var matches = 0
                        for (entry in history().asReversed()) {
                            if (entry.role == "compaction" || entry.toolName == "context_checkpoint") continue
                            val at = entry.content.indexOf(query, ignoreCase = true)
                            if (at < 0) continue
                            add(buildJsonObject {
                                put("id", entry.entryId)
                                put("role", entry.role)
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
