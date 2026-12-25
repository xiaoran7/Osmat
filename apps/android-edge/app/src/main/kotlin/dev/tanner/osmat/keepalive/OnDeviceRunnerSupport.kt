package dev.tanner.osmat.keepalive

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Pure SSE event emission, token usage serialization, and private memory redaction helpers
 * extracted from [OnDeviceAgentRunner] to keep each source file under the 800-line ceiling.
 *
 * Author: Tanner
 */
internal object OnDeviceRunnerSupport {

    private const val DEFAULT_MEMORY_VIEW_ENTRYPOINT = "GET /v1/memory"
    private val SAFE_MEMORY_ACTION_RE = Regex("^[a-zA-Z0-9_-]{1,24}$")

    fun hasUsageMetrics(usage: PhoneDirectWireClient.AgentTokenUsage): Boolean =
        usage.inputTokens != null ||
            usage.outputTokens != null ||
            usage.cacheReadTokens != null ||
            usage.cacheWriteTokens != null ||
            usage.cacheInputTokens != null ||
            usage.totalInputTokens != null

    fun usageToJson(usage: PhoneDirectWireClient.AgentTokenUsage): JsonObject = buildJsonObject {
        usage.inputTokens?.let { put("inputTokens", it) }
        usage.outputTokens?.let { put("outputTokens", it) }
        usage.totalInputTokens?.let { put("totalInputTokens", it) }
        usage.cacheInputTokens?.let { put("cacheInputTokens", it) }
        usage.cacheReadTokens?.let { put("cacheReadTokens", it) }
        usage.cacheWriteTokens?.let { put("cacheWriteTokens", it) }
    }

    fun emitCompaction(
        emit: (String, JsonObject) -> Unit,
        runId: String,
        sessionId: String,
        trigger: String,
        comp: OnDeviceAgentHelpers.CompactionOutcome,
    ) {
        emit("compaction_done", buildJsonObject {
            put("type", "compaction_done"); put("runId", runId); put("sessionId", sessionId); put("trigger", trigger)
            put("tokensBefore", comp.tokensBefore); put("tokensAfter", comp.tokensAfter); put("summary", comp.summary)
        })
    }

    fun emitRunError(
        emit: (String, JsonObject) -> Unit,
        runId: String,
        sessionId: String,
        turn: Int,
        code: String,
        message: String,
    ) {
        emit("run_error", buildJsonObject {
            put("type", "run_error"); put("ok", false); put("runId", runId); put("sessionId", sessionId)
            put("turn", turn); put("code", code); put("message", message); put("error", message)
        })
    }

    fun emitToolStart(
        emit: (String, JsonObject) -> Unit,
        runId: String,
        sessionId: String,
        turn: Int,
        call: PhoneDirectWireClient.AgentToolCall,
    ) {
        val safeInput = if (isMemoryManageToolName(call.name)) {
            buildRedactedMemoryEnvelope(call.arguments)
        } else {
            call.arguments
        }
        emit("tool_start", buildJsonObject {
            put("type", "tool_start"); put("runId", runId); put("sessionId", sessionId); put("turn", turn)
            put("toolCallId", call.id); put("name", call.name); put("toolName", call.name); put("input", safeInput)
        })
    }

    fun emitToolEnd(
        emit: (String, JsonObject) -> Unit,
        runId: String,
        sessionId: String,
        turn: Int,
        call: PhoneDirectWireClient.AgentToolCall,
        status: String,
        ok: Boolean,
        durationMs: Long,
        output: String,
    ) {
        val safeOutput = if (isMemoryManageToolName(call.name) && !isRedactedMemoryEnvelopeJson(output)) {
            buildRedactedMemoryEnvelope(call.arguments, output, ok).toString()
        } else {
            output
        }
        emit("tool_end", buildJsonObject {
            put("type", "tool_end"); put("runId", runId); put("sessionId", sessionId); put("turn", turn)
            put("toolCallId", call.id); put("name", call.name); put("toolName", call.name)
            put("status", status); put("ok", ok); put("isError", !ok); put("durationMs", durationMs)
            put("output", safeOutput); put("outputPreview", safeOutput.take(600))
        })
    }

    fun isRedactedMemoryEnvelopeJson(raw: String): Boolean {
        val obj = Json.parseObjectOrNull(raw) ?: return false
        return obj["redacted"].boolOrNull() == true &&
            obj["name"].strOrNull()?.isNotBlank() == true &&
            obj["view"].strOrNull()?.isNotBlank() == true
    }

    fun buildRedactedMemoryEnvelope(
        arguments: JsonObject,
        rawOutput: String? = null,
        ok: Boolean? = null,
    ): JsonObject {
        val parsedOut = rawOutput?.let { Json.parseObjectOrNull(it) }
        val rawTarget = parsedOut?.get("target").strOrNull() ?: arguments["target"].strOrNull()
        val name = when (rawTarget?.trim()?.lowercase()) {
            "user", "user.md" -> "USER.md"
            else -> "MEMORY.md"
        }
        val rawAction = (arguments["operation"].strOrNull() ?: arguments["action"].strOrNull())?.trim().orEmpty()
        val action = rawAction.takeIf { SAFE_MEMORY_ACTION_RE.matches(it) }?.lowercase().orEmpty()
        val summary = when {
            ok == null && action.isNotEmpty() -> "Private memory $action (body redacted)"
            ok == null -> "Private memory call redacted by default"
            action.isNotEmpty() -> "Private memory $action (${if (ok) "ok" else "failed"}, body redacted)"
            else -> "Private memory output redacted by default"
        }
        return buildJsonObject {
            put("redacted", true)
            put("name", name)
            put("summary", summary)
            put("view", DEFAULT_MEMORY_VIEW_ENTRYPOINT)
        }
    }
}
