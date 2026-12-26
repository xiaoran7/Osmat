package dev.tanner.osmat.keepalive

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * SSE event emission and token-usage JSON formatting helpers for [OnDeviceAgentRunner].
 * Keeps [OnDeviceAgentRunner] well within the 800-line file cap.
 *
 * Author: Tanner
 */
internal object OnDeviceAgentEventSupport {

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
            OnDeviceToolPersistenceSupport.buildRedactedMemoryEnvelope(call.arguments)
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
        val safeOutput = if (isMemoryManageToolName(call.name) && !OnDeviceToolPersistenceSupport.isRedactedMemoryEnvelopeJson(output)) {
            OnDeviceToolPersistenceSupport.buildRedactedMemoryEnvelope(call.arguments, output, ok).toString()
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
}
