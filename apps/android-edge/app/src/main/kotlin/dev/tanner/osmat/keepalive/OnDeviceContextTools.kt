package dev.tanner.osmat.keepalive

import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentTokenUsage
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentToolCall
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentToolSpec
import dev.tanner.osmat.security.SecureConfigStore.StoredContext
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal fun sessionContext(history: List<StoredSessionMessage>): StoredContext {
    val last = history.indexOfLast { it.role == "compaction" && it.checkpointContext != null }
    val previous = history.getOrNull(last)?.checkpointContext
    val first = previous?.initialRequest?.takeIf { it.isNotEmpty() }
        ?: history.firstOrNull { it.role == "user" }?.content?.take(220).orEmpty()
    val tools = previous?.tools.orEmpty().toMutableSet()
    val sessions = previous?.pcSessions.orEmpty().toMutableList()
    for (i in last + 1 until history.size) {
        val entry = history[i]
        if (entry.role != "tool" && entry.role != "tool_result") continue
        if (entry.toolName == "tool_search" && !entry.isError) {
            val result = Json.parseObjectOrNull(entry.content)
            result?.get("activated").arrOrNull()?.mapNotNullTo(tools) { it.strOrNull() }
        }
        if (entry.toolName != "pc_control") continue
        val page = Json.parseObjectOrNull(entry.content) ?: continue
        val runner = page["runnerId"].strOrNull() ?: continue
        val hub = page["hubSessionId"].strOrNull() ?: continue
        val cursor = page["cursor"].longOrNull() ?: continue
        tools.add("pc_control")
        sessions.removeAll { it["runnerId"] == page["runnerId"] && it["hubSessionId"] == page["hubSessionId"] }
        sessions.add(buildJsonObject {
            put("runnerId", runner)
            put("hubSessionId", hub)
            put("after", cursor)
            for (key in listOf("commandId", "status", "state", "code")) page[key]?.let { put(key, it) }
        })
    }
    return StoredContext(first, tools.toList(), sessions.takeLast(3))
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
