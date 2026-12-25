package dev.tanner.osmat.magpie

import dev.tanner.osmat.keepalive.arrOrNull
import dev.tanner.osmat.keepalive.boolOrNull
import dev.tanner.osmat.keepalive.objOrNull
import dev.tanner.osmat.keepalive.parseObjectOrNull
import dev.tanner.osmat.keepalive.strOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import kotlin.math.abs

/**
 * Pure-Kotlin Payload Normalizers for Magpie `:3425` Cloud Telemetry (`MagpiePayloadNormalizer.kt`).
 *
 * Author: Tanner
 *
 * Mirrors `packages/plugins/src/magpie-cloud-normalizers.ts` and `magpie-cloud-client.ts`
 * so Android Edge `/limit`, `/usage`, `/dashboard`, and `/mcp/call` responses match Node parity.
 */
internal object MagpiePayloadNormalizer {

    private const val DAY_MS = 86_400_000L
    private const val UTF8_BOM = '\uFEFF'
    private val HTML_PREFIX_REGEX = Regex("^<(?:!doctype\\s+html|html\\b)", RegexOption.IGNORE_CASE)
    private val SSE_BLOCK_SPLIT_REGEX = Regex("\\r?\\n\\r?\\n")
    private val SSE_LINE_SPLIT_REGEX = Regex("\\r?\\n")
    private val EXCLUSIVE_CACHE_REGEX = Regex("(?:^|[\\s/_:.-])(?:anthropic|claude)(?:$|[\\s/_:.-])|^claude-", RegexOption.IGNORE_CASE)
    private val INCLUSIVE_CACHE_REGEX = Regex(
        "(?:^|[\\s/_:.-])(?:openai|gemini|google|codex|chatgpt|deepseek|qwen|mistral|xai|grok|groq|moonshot|kimi|glm|zhipu|minimax|doubao)(?:$|[\\s/_:.-])|^(?:gpt-|o[134](?:-|$)|gemini-|codex)",
        RegexOption.IGNORE_CASE,
    )

    private fun stripLeadingBom(raw: String): String = raw.trimStart(UTF8_BOM)

    fun validateSuccessBody(
        json: Json,
        rawText: String,
        contentType: String,
        allowMcpSse: Boolean,
    ): MagpieCloudGatewayClient.GatewayCallResult? {
        val trimmed = stripLeadingBom(rawText).trim()
        val parsed = if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            runCatching { json.parseToJsonElement(trimmed) }.getOrNull()
        } else {
            null
        }
        if (parsed is JsonObject || parsed is JsonArray) return null
        val ct = contentType.lowercase()
        val isHtml = ct.contains("html") || HTML_PREFIX_REGEX.containsMatchIn(trimmed)
        val validMcpSse = allowMcpSse && !isHtml &&
            (ct.contains("text/event-stream") || (ct.isBlank() && "data:" in trimmed))
        if (validMcpSse) return null
        return MagpieCloudGatewayClient.GatewayCallResult(
            ok = false,
            status = 502,
            bodyJson = buildJsonObject {
                put("ok", false)
                put("error", "MAGPIE_INVALID_RESPONSE")
                put("code", "MAGPIE_INVALID_RESPONSE")
                put("message", "Magpie Gateway returned non-JSON response (${ct.ifBlank { "unknown content-type" }}).")
            }.toString(),
            errorCode = "MAGPIE_INVALID_RESPONSE",
            rawText = rawText,
        )
    }

    private data class MutableUsageBucket(
        val key: String,
        val label: String,
        var requests: Double = 0.0,
        var inputTokens: Double = 0.0,
        var outputTokens: Double = 0.0,
        var cacheReadTokens: Double = 0.0,
        var totalTokens: Double = 0.0,
        var costUsd: Double = 0.0,
        var errors: Double? = null,
    ) {
        fun toJson(): JsonObject = buildJsonObject {
            put("key", key)
            put("label", label)
            putNumber("requests", requests)
            putNumber("inputTokens", inputTokens)
            putNumber("outputTokens", outputTokens)
            putNumber("cacheReadTokens", cacheReadTokens)
            putNumber("totalTokens", totalTokens)
            putNumber("costUsd", costUsd)
            errors?.let { putNumber("errors", it) }
        }
    }

    fun normalizeKeyLimit(raw: JsonObject?): JsonObject {
        val o = raw ?: buildJsonObject {}
        return buildJsonObject {
            put("ok", true)
            put("full", o["full"].boolOrNull() != false)
            put("held", o["held"].boolOrNull() == true)
            firstNonEmptyStr(o, "label", "name")?.let { put("label", it) }
            firstOptNum(o, "rpm_limit", "rpm", "rpmLimit")?.let { putNumber("rpmLimit", it) }
            firstOptNum(o, "tpm_limit", "tpm", "tpmLimit")?.let { putNumber("tpmLimit", it) }
            firstOptNum(o, "daily_budget_usd", "daily_limit_usd", "dailyBudgetUsd")?.let { putNumber("dailyBudgetUsd", it) }
            firstOptNum(o, "daily_spent_usd", "daily_used_usd", "dailySpentUsd")?.let { putNumber("dailySpentUsd", it) }
            firstOptNum(o, "monthly_budget_usd", "monthly_limit_usd", "monthlyBudgetUsd")?.let { putNumber("monthlyBudgetUsd", it) }
            firstOptNum(o, "monthly_spent_usd", "monthly_used_usd", "monthlySpentUsd")?.let { putNumber("monthlySpentUsd", it) }
            val allowed = (o["allowed_models"] ?: o["allowedModels"]).arrOrNull()
            if (allowed != null) {
                put(
                    "allowedModels",
                    buildJsonArray {
                        for (item in allowed) {
                            val s = item.strOrNull() ?: (item as? JsonPrimitive)?.content ?: item.toString()
                            add(JsonPrimitive(s))
                        }
                    },
                )
            }
            put("raw", o)
        }
    }

    fun normalizeBucketList(raw: JsonElement?): List<JsonObject> = when (raw) {
        is JsonArray -> raw.mapIndexed { idx, item ->
            val o = item.objOrNull() ?: buildJsonObject {}
            val key = firstNonEmptyStr(o, "id", "model", "provider", "account", "key") ?: "b_$idx"
            normalizeBucketItem(key, o)
        }
        is JsonObject -> raw.entries.map { (key, value) ->
            normalizeBucketItem(key, value.objOrNull() ?: buildJsonObject {})
        }
        else -> emptyList()
    }

    private fun resolveCacheAccountingMode(raw: JsonObject, contextHint: String? = null): String {
        val sep = raw["separate_cache"].boolOrNull() ?: raw["separateCache"].boolOrNull()
        if (sep == true) return "exclusive"
        if (sep == false) return "inclusive"
        val explicitMode = firstNonEmptyStr(raw, "cache_accounting", "cacheAccounting")?.lowercase()
        if (explicitMode == "exclusive" || explicitMode == "separate") return "exclusive"
        if (explicitMode == "inclusive") return "inclusive"

        val hints = listOf(
            raw["provider"].strOrNull(),
            raw["providerName"].strOrNull(),
            raw["resolved_provider"].strOrNull(),
            raw["vendor"].strOrNull(),
            raw["model"].strOrNull(),
            raw["model_name"].strOrNull(),
            raw["served"].strOrNull(),
            raw["req"].strOrNull(),
            raw["resolved_model"].strOrNull(),
            contextHint,
            raw["id"].strOrNull(),
            raw["key"].strOrNull(),
        )
        for (h in hints) {
            val s = h?.trim().orEmpty()
            if (s.isEmpty()) continue
            if (EXCLUSIVE_CACHE_REGEX.containsMatchIn(s)) return "exclusive"
            if (INCLUSIVE_CACHE_REGEX.containsMatchIn(s)) return "inclusive"
        }
        return "unknown"
    }

    internal fun resolveUsageTotalTokens(
        raw: JsonObject,
        input: Double,
        output: Double,
        cacheRead: Double,
        cacheWrite: Double = 0.0,
        contextHint: String? = null,
    ): Double {
        firstOptNum(raw, "total_tokens", "totalTokens", "tokens")?.let { return it }
        return when (resolveCacheAccountingMode(raw, contextHint)) {
            "exclusive" -> input + output + cacheRead + cacheWrite
            "inclusive" -> maxOf(input, cacheRead, cacheWrite) + output
            else -> if (cacheWrite > 0.0 || cacheRead > input) {
                input + output + cacheRead + cacheWrite
            } else {
                input + output
            }
        }
    }

    fun normalizeUsageSummary(
        raw: JsonObject?,
        window: String = "24h",
        nowMs: Long = System.currentTimeMillis(),
    ): JsonObject {
        val o = raw ?: buildJsonObject {}
        val cleanWin = window.trim().ifEmpty { "24h" }
        val windowed = summarizeUsageWindowFromSeries(o, cleanWin, nowMs)
        if (windowed != null) {
            return buildJsonObject {
                put("ok", true)
                put("window", cleanWin)
                for ((k, v) in windowed) put(k, v)
            }
        }
        val totals = o["totals"].objOrNull() ?: o["summary"].objOrNull() ?: o
        val input = firstNum(totals, "input_tokens", "inputTokens", "input")
        val output = firstNum(totals, "output_tokens", "outputTokens", "output")
        val cacheRead = firstNum(totals, "cache_read_tokens", "cacheReadTokens", "cache_read")
        val cacheWrite = firstNum(totals, "cache_write_tokens", "cacheWriteTokens", "cache_write")
        val summaryHint = firstNonEmptyStr(totals, "provider", "providerName", "model")
            ?: firstNonEmptyStr(o, "provider", "providerName", "model")
        val totalTokens = resolveUsageTotalTokens(totals, input, output, cacheRead, cacheWrite, summaryHint)
        val byModel = normalizeBucketList(o["by_model"] ?: o["byModel"] ?: o["models"]).take(24)
        val byProvider = normalizeBucketList(o["by_provider"] ?: o["byProvider"] ?: o["providers"]).take(24)
        val byAccount = normalizeBucketList(o["by_account"] ?: o["byAccount"] ?: o["accounts"]).take(24)
        return buildJsonObject {
            put("ok", true)
            put("window", cleanWin)
            putNumber("requests", firstNum(totals, "requests", "calls", "count"))
            putNumber("inputTokens", input)
            putNumber("outputTokens", output)
            putNumber("cacheReadTokens", cacheRead)
            putNumber("cacheWriteTokens", cacheWrite)
            putNumber("totalTokens", totalTokens)
            putNumber("costUsd", firstNum(totals, "cost_usd", "costUsd", "cost"))
            putNumber("errors", firstNum(totals, "errors"))
            put("byModel", JsonArray(byModel))
            put("byProvider", JsonArray(byProvider))
            put("byAccount", JsonArray(byAccount))
        }
    }

    fun normalizeMcpToolsResult(
        json: Json,
        server: String,
        res: MagpieCloudGatewayClient.GatewayCallResult,
        expectedId: String? = null,
    ): MagpieCloudGatewayClient.GatewayCallResult {
        if (!res.ok) {
            return MagpieCloudGatewayClient.GatewayCallResult(
                ok = false,
                status = res.status,
                bodyJson = buildJsonObject {
                    put("ok", false)
                    put("server", server)
                    put("tools", JsonArray(emptyList()))
                    put("error", res.errorCode ?: "HTTP_${res.status}")
                }.toString(),
                errorCode = res.errorCode,
            )
        }
        val rpcObj = parseMcpRpcEnvelope(json, res.rawText.ifBlank { res.bodyJson }, expectedId)
        if (rpcObj == null || (!rpcObj.containsKey("result") && !rpcObj.containsKey("error"))) {
            return MagpieCloudGatewayClient.GatewayCallResult(
                ok = false,
                status = 502,
                bodyJson = buildJsonObject {
                    put("ok", false)
                    put("server", server)
                    put("tools", JsonArray(emptyList()))
                    put("error", "MAGPIE_INVALID_RESPONSE")
                    put("code", "MAGPIE_INVALID_RESPONSE")
                }.toString(),
                errorCode = "MAGPIE_INVALID_RESPONSE",
            )
        }
        val errEl = rpcObj["error"]
        val errMsg = errEl.objOrNull()?.get("message").strOrNull() ?: errEl.strOrNull()
        if (errMsg != null) {
            return MagpieCloudGatewayClient.GatewayCallResult(
                ok = false,
                status = 502,
                bodyJson = buildJsonObject {
                    put("ok", false)
                    put("server", server)
                    put("tools", JsonArray(emptyList()))
                    put("error", errMsg)
                }.toString(),
                errorCode = "MCP_RPC_ERROR",
            )
        }
        val toolsArr = rpcObj["result"].objOrNull()?.get("tools").arrOrNull() ?: JsonArray(emptyList())
        return MagpieCloudGatewayClient.GatewayCallResult(
            ok = true,
            status = 200,
            bodyJson = buildJsonObject {
                put("ok", true)
                put("server", server)
                put("tools", toolsArr)
            }.toString(),
        )
    }

    fun normalizeMcpCallResult(
        server: String,
        tool: String,
        rpcObj: JsonObject?,
        fallbackBody: String,
    ): MagpieCloudGatewayClient.GatewayCallResult {
        if (rpcObj == null || (!rpcObj.containsKey("result") && !rpcObj.containsKey("error"))) {
            return MagpieCloudGatewayClient.GatewayCallResult(
                ok = false,
                status = 502,
                bodyJson = buildJsonObject {
                    put("ok", false)
                    put("server", server)
                    put("tool", tool)
                    put("contentText", "")
                    put("error", "MAGPIE_INVALID_RESPONSE")
                    put("code", "MAGPIE_INVALID_RESPONSE")
                    put("message", "Magpie MCP server \"$server\" returned an invalid JSON-RPC envelope for tools/call.")
                }.toString(),
                errorCode = "MAGPIE_INVALID_RESPONSE",
            )
        }
        val errEl = rpcObj["error"]
        val errMsg = errEl.objOrNull()?.get("message").strOrNull() ?: errEl.strOrNull()
        if (errMsg != null) {
            return MagpieCloudGatewayClient.GatewayCallResult(
                ok = false,
                status = 502,
                bodyJson = buildJsonObject {
                    put("ok", false)
                    put("server", server)
                    put("tool", tool)
                    put("contentText", "")
                    put("error", errMsg)
                }.toString(),
                errorCode = "MCP_RPC_ERROR",
            )
        }
        val resultEl = rpcObj["result"]
        val resultObj = resultEl.objOrNull()
        val contentArr = resultObj?.get("content").arrOrNull()
        val joined = contentArr?.mapNotNull { it.objOrNull()?.get("text").strOrNull() }
            ?.filter { it.isNotEmpty() }
            ?.joinToString("\n")
            .orEmpty()
        val contentText = joined.ifEmpty { resultEl?.toString() ?: fallbackBody }
        if (resultObj?.get("isError").boolOrNull() == true) {
            val errorText = contentText.ifEmpty { "MCP tool returned isError=true" }
            return MagpieCloudGatewayClient.GatewayCallResult(
                ok = false,
                status = 502,
                bodyJson = buildJsonObject {
                    put("ok", false)
                    put("server", server)
                    put("tool", tool)
                    put("contentText", contentText)
                    put("error", errorText)
                }.toString(),
                errorCode = "MCP_TOOL_ERROR",
            )
        }
        return MagpieCloudGatewayClient.GatewayCallResult(
            ok = true,
            status = 200,
            bodyJson = buildJsonObject {
                put("ok", true)
                put("server", server)
                put("tool", tool)
                put("contentText", contentText)
            }.toString(),
        )
    }

    fun parseMcpRpcEnvelope(json: Json, raw: String, expectedId: String? = null): JsonObject? {
        val cleaned = stripLeadingBom(raw)
        val trimmed = cleaned.trim()
        if (trimmed.startsWith("{")) return json.parseObjectOrNull(trimmed)
        if ("data:" !in cleaned) return null

        val candidates = ArrayList<JsonObject>()
        for (block in cleaned.split(SSE_BLOCK_SPLIT_REGEX)) {
            val dataLines = block
                .split(SSE_LINE_SPLIT_REGEX)
                .filter { it.startsWith("data:") }
                .map { it.removePrefix("data:").removePrefix(" ") }
            if (dataLines.isEmpty()) continue
            val joined = json.parseObjectOrNull(dataLines.joinToString("\n"))
            if (joined != null && joined.isNotEmpty()) {
                candidates.add(joined)
                continue
            }
            if (dataLines.size > 1) {
                for (line in dataLines) {
                    val parsed = json.parseObjectOrNull(line.trim())
                    if (parsed != null && parsed.isNotEmpty()) candidates.add(parsed)
                }
            }
        }

        var matchedIdFrame: JsonObject? = null
        var idlessResultFrame: JsonObject? = null
        var fallback: JsonObject? = null
        for (i in candidates.indices.reversed()) {
            val cand = candidates[i]
            val hasPayload = cand.containsKey("result") || cand.containsKey("error")
            if (expectedId == null) {
                if (hasPayload) return cand
                if (fallback == null) fallback = cand
                continue
            }
            val candId = cand["id"].strOrNull()
            val hasExplicitId = candId != null
            if (hasExplicitId && candId != expectedId) continue
            if (hasExplicitId && hasPayload) return cand
            if (hasExplicitId && matchedIdFrame == null) matchedIdFrame = cand
            if (!hasExplicitId && hasPayload && idlessResultFrame == null) idlessResultFrame = cand
        }
        return if (expectedId == null) fallback else matchedIdFrame ?: idlessResultFrame
    }

    fun buildDashboardSnapshot(
        json: Json,
        resMap: Map<String, MagpieCloudGatewayClient.GatewayCallResult>,
        baseUrl: String,
        enabled: Boolean,
        window: String,
    ): Pair<MagpieCloudGatewayClient.GatewayCallResult, Boolean> {
        val degraded = mutableListOf<String>()
        var heldKeyMode = false
        for ((name, res) in resMap) {
            if (!res.ok) {
                degraded.add(name)
                if (res.heldKey) heldKeyMode = true
            }
        }
        val hello = resMap["hello"]!!
        val limit = resMap["limit"]!!
        val statusline = resMap["statusline"]!!
        val quotas = resMap["quotas"]!!
        val accounts = resMap["accounts"]!!
        val usage = resMap["usage"]!!
        val requests = resMap["usage_requests"]!!
        val concurrency = resMap["concurrency"]!!
        val trace = resMap["trace"]!!
        val mcp = resMap["mcp"]!!

        val limitObj = if (limit.ok) normalizeKeyLimit(json.parseObjectOrNull(stripLeadingBom(limit.bodyJson))) else null
        if (limitObj?.get("held").boolOrNull() == true || limitObj?.get("full").boolOrNull() == false) {
            heldKeyMode = true
        }
        val usageObj = if (usage.ok) normalizeUsageSummary(json.parseObjectOrNull(stripLeadingBom(usage.bodyJson)), window) else null
        fun parseEl(raw: String): JsonElement? = runCatching { json.parseToJsonElement(stripLeadingBom(raw).trim()) }.getOrNull()

        val anyOk = hello.ok || limit.ok || statusline.ok || quotas.ok || usage.ok || requests.ok || mcp.ok
        val invalidResponse = !anyOk && resMap.values.any { it.errorCode == "MAGPIE_INVALID_RESPONSE" }
        val snapshot = buildJsonObject {
            put("ok", anyOk)
            put("configured", true)
            put("enabled", enabled)
            put("probedAt", Instant.now().toString())
            put("effectiveBaseUrl", baseUrl)
            put("heldKeyMode", heldKeyMode)
            put("degradedEndpoints", buildJsonArray { degraded.forEach { add(JsonPrimitive(it)) } })
            if (invalidResponse) {
                put("error", "MAGPIE_INVALID_RESPONSE")
                put("code", "MAGPIE_INVALID_RESPONSE")
                put("message", "Magpie Gateway returned non-JSON response.")
            } else if (!anyOk) {
                put("error", "Unable to reach Magpie Gateway endpoints.")
            }
            if (hello.ok) parseEl(hello.bodyJson)?.let { put("hello", it) }
            if (limitObj != null) put("limit", limitObj)
            if (statusline.ok) parseEl(statusline.bodyJson)?.let { put("statusline", it) }
            if (quotas.ok) parseEl(quotas.bodyJson)?.let { put("quotas", it) }
            if (accounts.ok) parseEl(accounts.bodyJson)?.let { put("accounts", it) }
            if (usageObj != null) put("usage", usageObj)
            if (requests.ok) parseEl(requests.bodyJson)?.let { put("recentRequestsRaw", it) }
            if (concurrency.ok) parseEl(concurrency.bodyJson)?.let { put("concurrency", it) }
            if (trace.ok) parseEl(trace.bodyJson)?.let { put("traceRaw", it) }
            if (mcp.ok) parseEl(mcp.bodyJson)?.let { put("mcpRaw", it) }
        }
        return if (invalidResponse) {
            MagpieCloudGatewayClient.GatewayCallResult(
                ok = false,
                status = 502,
                bodyJson = snapshot.toString(),
                heldKey = heldKeyMode,
                errorCode = "MAGPIE_INVALID_RESPONSE",
            ) to false
        } else {
            MagpieCloudGatewayClient.GatewayCallResult(true, 200, snapshot.toString(), heldKeyMode) to anyOk
        }
    }

    private fun summarizeUsageWindowFromSeries(
        rawUsage: JsonObject,
        window: String,
        nowMs: Long,
    ): JsonObject? {
        val series = rawUsage["series"].arrOrNull()
        if (series == null || series.isEmpty()) return null
        val win = window.trim().lowercase()
        if (win == "30d" || win == "all") return null
        val daysBack = when (win) {
            "24h", "1d" -> 1
            "7d" -> 7
            else -> 0
        }
        if (daysBack == 0) return null

        val cutoffMs = nowMs - daysBack * DAY_MS
        var parseableCount = 0
        val selected = series.filter { entry ->
            val ts = parseIsoTimestampMs(entry.objOrNull()?.get("time").strOrNull())
            if (ts == null) return@filter false
            parseableCount += 1
            ts >= cutoffMs
        }
        if (parseableCount == 0) return null

        var requests = 0.0
        var inputTokens = 0.0
        var outputTokens = 0.0
        var cacheReadTokens = 0.0
        var cacheWriteTokens = 0.0
        var totalTokens = 0.0
        var costUsd = 0.0
        var errors = 0.0
        val modelMap = LinkedHashMap<String, MutableUsageBucket>()
        val providerMap = LinkedHashMap<String, MutableUsageBucket>()
        val accountMap = LinkedHashMap<String, MutableUsageBucket>()

        fun accumulateBucket(map: MutableMap<String, MutableUsageBucket>, key: String, rawVal: JsonElement) {
            val bo = rawVal.objOrNull() ?: buildJsonObject {}
            val prev = map.getOrPut(key) {
                MutableUsageBucket(key = key, label = firstNonEmptyStr(bo, "label", "name") ?: key)
            }
            val input = firstNum(bo, "input_tokens", "inputTokens", "input")
            val output = firstNum(bo, "output_tokens", "outputTokens", "output")
            val cacheRead = firstNum(bo, "cache_read_tokens", "cacheReadTokens", "cache_read")
            val cacheWrite = firstNum(bo, "cache_write_tokens", "cacheWriteTokens", "cache_write")
            val bucketErrors = firstOptNum(bo, "errors")
            prev.requests += firstNum(bo, "calls", "requests", "count")
            prev.inputTokens += input
            prev.outputTokens += output
            prev.cacheReadTokens += cacheRead
            prev.totalTokens += resolveUsageTotalTokens(bo, input, output, cacheRead, cacheWrite, key)
            prev.costUsd += firstNum(bo, "cost", "costUsd", "cost_usd")
            if (bucketErrors != null) {
                prev.errors = (prev.errors ?: 0.0) + bucketErrors
            }
        }

        for (item in selected) {
            val eo = item.objOrNull() ?: continue
            val bInput = firstNum(eo, "input", "input_tokens", "inputTokens")
            val bOutput = firstNum(eo, "output", "output_tokens", "outputTokens")
            val bCacheRead = firstNum(eo, "cache_read", "cache_read_tokens", "cacheReadTokens")
            val bCacheWrite = firstNum(eo, "cache_write", "cache_write_tokens", "cacheWriteTokens")
            requests += firstNum(eo, "calls", "requests")
            inputTokens += bInput
            outputTokens += bOutput
            cacheReadTokens += bCacheRead
            cacheWriteTokens += bCacheWrite
            val entryHint = firstNonEmptyStr(eo, "provider", "providerName", "model")
                ?: firstNonEmptyStr(rawUsage, "provider", "providerName", "model")
            totalTokens += resolveUsageTotalTokens(eo, bInput, bOutput, bCacheRead, bCacheWrite, entryHint)
            costUsd += firstNum(eo, "cost", "cost_usd", "costUsd")
            errors += firstNum(eo, "errors")
            val by = eo["by"].objOrNull() ?: continue
            by["model"].objOrNull()?.forEach { (k, v) -> accumulateBucket(modelMap, k, v) }
            by["provider"].objOrNull()?.forEach { (k, v) -> accumulateBucket(providerMap, k, v) }
            by["account"].objOrNull()?.forEach { (k, v) -> accumulateBucket(accountMap, k, v) }
        }

        val byModel = modelMap.values.sortedByDescending { it.totalTokens }.take(20).map { it.toJson() }
        val byProvider = providerMap.values.sortedByDescending { it.totalTokens }.take(20).map { it.toJson() }
        val byAccount = accountMap.values.sortedByDescending { it.totalTokens }.take(20).map { it.toJson() }

        return buildJsonObject {
            putNumber("requests", requests)
            putNumber("inputTokens", inputTokens)
            putNumber("outputTokens", outputTokens)
            putNumber("cacheReadTokens", cacheReadTokens)
            putNumber("cacheWriteTokens", cacheWriteTokens)
            putNumber("totalTokens", totalTokens)
            putNumber("costUsd", costUsd)
            putNumber("errors", errors)
            put("byModel", JsonArray(byModel))
            put("byProvider", JsonArray(byProvider))
            put("byAccount", JsonArray(byAccount))
        }
    }

    private fun normalizeBucketItem(key: String, o: JsonObject): JsonObject {
        val input = firstNum(o, "input_tokens", "inputTokens", "input")
        val output = firstNum(o, "output_tokens", "outputTokens", "output")
        val cacheRead = firstNum(o, "cache_read_tokens", "cacheReadTokens", "cache_read")
        val cacheWrite = firstNum(o, "cache_write_tokens", "cacheWriteTokens", "cache_write")
        val total = resolveUsageTotalTokens(o, input, output, cacheRead, cacheWrite, key)
        return MutableUsageBucket(
            key = key,
            label = firstNonEmptyStr(o, "label", "name") ?: key,
            requests = firstNum(o, "requests", "calls", "count"),
            inputTokens = input,
            outputTokens = output,
            cacheReadTokens = cacheRead,
            totalTokens = total,
            costUsd = firstNum(o, "cost_usd", "costUsd", "cost"),
            errors = firstOptNum(o, "errors"),
        ).toJson()
    }

    private fun parseIsoTimestampMs(raw: String?): Long? {
        val s = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        runCatching { return Instant.parse(s).toEpochMilli() }
        runCatching { return OffsetDateTime.parse(s).toInstant().toEpochMilli() }
        runCatching { return LocalDate.parse(s).atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli() }
        runCatching { return LocalDateTime.parse(s).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli() }
        return null
    }

    private fun firstNonEmptyStr(o: JsonObject, vararg keys: String): String? {
        for (k in keys) {
            val v = o[k].strOrNull()?.trim()
            if (!v.isNullOrEmpty()) return v
        }
        return null
    }

    private fun firstOptNum(o: JsonObject, vararg keys: String): Double? {
        for (k in keys) {
            val el = o[k] as? JsonPrimitive ?: continue
            val n = if (el.isString) el.content.trim().takeIf { it.isNotEmpty() }?.toDoubleOrNull() else el.doubleOrNull
            if (n != null && n.isFinite()) return n
        }
        return null
    }

    private fun firstNum(o: JsonObject, vararg keys: String): Double = firstOptNum(o, *keys) ?: 0.0

    private fun JsonObjectBuilder.putNumber(key: String, value: Double) {
        if (!value.isFinite()) {
            put(key, 0)
            return
        }
        val asLong = value.toLong()
        if (value == asLong.toDouble() && abs(value) < 1e15) {
            put(key, asLong)
        } else {
            put(key, value)
        }
    }
}
