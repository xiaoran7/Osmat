package dev.tanner.osmat.keepalive

import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.security.SecureConfigStore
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

    fun resolveReportedPromptTokens(usage: PhoneDirectWireClient.AgentTokenUsage?): Int? {
        if (usage == null || !hasUsageMetrics(usage)) return null
        val totalInput = (usage.totalInputTokens ?: 0).coerceAtLeast(0)
        if (totalInput > 0) return totalInput
        val cacheInput = (usage.cacheInputTokens ?: 0).coerceAtLeast(0)
        val input = (usage.inputTokens ?: 0).coerceAtLeast(0)
        val cacheTotal = (usage.cacheReadTokens ?: 0).coerceAtLeast(0) +
            (usage.cacheWriteTokens ?: 0).coerceAtLeast(0)
        val resolved = maxOf(input, cacheInput, cacheTotal)
        return resolved.takeIf { it > 0 }
    }

    fun estimateThresholdContextTokens(
        currentEstimatedTokens: Int,
        lastTurnUsage: PhoneDirectWireClient.AgentTokenUsage?,
        lastUsageBaselineEstimated: Int?,
    ): Int {
        val currentEstimated = currentEstimatedTokens.coerceAtLeast(0)
        val reportedPromptTokens = resolveReportedPromptTokens(lastTurnUsage) ?: return currentEstimated
        val baseline = (lastUsageBaselineEstimated ?: currentEstimated).coerceAtLeast(0)
        val postTurnDelta = (currentEstimated - baseline).coerceAtLeast(0)
        return maxOf(currentEstimated, reportedPromptTokens + postTurnDelta)
    }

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

    internal class RunUsageAccumulator {
        private var inputTokens: Int? = null
        private var outputTokens: Int? = null
        private var cacheReadTokens: Int? = null
        private var cacheWriteTokens: Int? = null
        private var cacheInputTokens: Int? = null
        private var totalInputTokens: Int? = null

        var lastTurnUsage: PhoneDirectWireClient.AgentTokenUsage? = null
            private set

        var thresholdUsage: PhoneDirectWireClient.AgentTokenUsage? = null
            private set

        private var thresholdBaselineEstimated: Int? = null

        var hasRecordedUsage: Boolean = false
            private set

        fun record(usage: PhoneDirectWireClient.AgentTokenUsage, baselineEstimated: Int? = null) {
            inputTokens = addOpt(inputTokens, usage.inputTokens)
            outputTokens = addOpt(outputTokens, usage.outputTokens)
            cacheInputTokens = addOpt(cacheInputTokens, usage.cacheInputTokens)
            cacheReadTokens = addOpt(cacheReadTokens, usage.cacheReadTokens)
            cacheWriteTokens = addOpt(cacheWriteTokens, usage.cacheWriteTokens)
            totalInputTokens = addOpt(totalInputTokens, usage.totalInputTokens)
            if (hasUsageMetrics(usage)) {
                hasRecordedUsage = true
                lastTurnUsage = usage
                if (baselineEstimated != null) {
                    thresholdUsage = usage
                    thresholdBaselineEstimated = baselineEstimated.coerceAtLeast(0)
                }
            }
        }

        fun recordThresholdUsage(usage: PhoneDirectWireClient.AgentTokenUsage, baselineEstimated: Int) {
            if (hasUsageMetrics(usage)) {
                thresholdUsage = usage
                thresholdBaselineEstimated = baselineEstimated.coerceAtLeast(0)
            }
        }

        fun resetThresholdBaseline() {
            thresholdUsage = null
            thresholdBaselineEstimated = null
        }

        fun calibratedContextTokens(currentEstimatedTokens: Int): Int =
            estimateThresholdContextTokens(currentEstimatedTokens, thresholdUsage, thresholdBaselineEstimated)

        fun totalUsage(): PhoneDirectWireClient.AgentTokenUsage = PhoneDirectWireClient.AgentTokenUsage(
            inputTokens = inputTokens,
            outputTokens = outputTokens,
            cacheReadTokens = cacheReadTokens,
            cacheWriteTokens = cacheWriteTokens,
            cacheInputTokens = cacheInputTokens,
            totalInputTokens = totalInputTokens,
        )

        private fun addOpt(acc: Int?, delta: Int?): Int? = when {
            delta == null -> acc
            acc == null -> delta
            else -> acc + delta
        }
    }

    fun emitRunError(
        emit: (String, JsonObject) -> Unit,
        runId: String,
        sessionId: String,
        turn: Int,
        code: String,
        message: String,
        usage: PhoneDirectWireClient.AgentTokenUsage? = null,
        lastTurnUsage: PhoneDirectWireClient.AgentTokenUsage? = null,
        aborted: Boolean = false,
    ) {
        emit("run_error", buildJsonObject {
            put("type", "run_error"); put("ok", false); put("runId", runId); put("sessionId", sessionId)
            put("turn", turn); put("code", code); put("message", message); put("error", message)
            if (aborted) put("aborted", true)
            if (usage != null) put("usage", usageToJson(usage))
            if (lastTurnUsage != null) put("lastTurnUsage", usageToJson(lastTurnUsage))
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

    fun resolveMagpieHeadersAndMcp(
        configStore: SecureConfigStore,
        magpieClient: MagpieCloudGatewayClient?,
        resolvedBaseUrl: String,
        targetHeaders: MutableMap<String, String>,
        sessionId: String? = null,
    ): List<String> {
        val mpCfg = configStore.getMagpiePluginConfig()
        val client = magpieClient ?: return emptyList()
        if (!mpCfg.enabled) return emptyList()
        val effMp = client.resolveEffectiveConnection()
        if (!effMp.originBound || effMp.baseUrl.isBlank()) return emptyList()
        if (HttpOriginGuard.isSameOrigin(resolvedBaseUrl, effMp.baseUrl)) {
            if (!sessionId.isNullOrBlank()) targetHeaders["X-Magpie-Session"] = sessionId.trim()
            if (effMp.pinnedAccount.isNotBlank()) targetHeaders["X-Magpie-Account"] = effMp.pinnedAccount
            if (resolvedBaseUrl.startsWith("https://", ignoreCase = true) && effMp.cfClientId.isNotBlank() && effMp.cfClientSecret.isNotBlank()) {
                targetHeaders["CF-Access-Client-Id"] = effMp.cfClientId
                targetHeaders["CF-Access-Client-Secret"] = effMp.cfClientSecret
            }
        }
        return mpCfg.enabledMcpServers
    }
}
