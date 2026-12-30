package dev.tanner.osmat.magpie

import dev.tanner.osmat.keepalive.boolOrNull
import dev.tanner.osmat.keepalive.objOrNull
import dev.tanner.osmat.keepalive.strOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull

/**
 * Pure cache-accounting and usage-total helpers for Android Magpie telemetry (`MagpieUsageNormalizationSupport.kt`).
 *
 * Author: Tanner
 *
 * Mirrors `packages/plugins/src/magpie-cloud-normalizers.ts` cache-mode inference and aggregated token resolution.
 */
internal object MagpieUsageNormalizationSupport {

    private val EXCLUSIVE_CACHE_REGEX = Regex("(?:^|[\\s/_:.-])(?:anthropic|claude)(?:$|[\\s/_:.-])|^claude-", RegexOption.IGNORE_CASE)
    private val INCLUSIVE_CACHE_REGEX = Regex(
        "(?:^|[\\s/_:.-])(?:openai|gemini|google|codex|chatgpt|deepseek|qwen|mistral|xai|grok|groq|moonshot|kimi|glm|zhipu|minimax|doubao)(?:$|[\\s/_:.-])|^(?:gpt-|o[134](?:-|$)|gemini-|codex)",
        RegexOption.IGNORE_CASE,
    )

    fun resolveCacheAccountingMode(raw: JsonObject, contextHint: String? = null): String {
        val separateSnake = raw["separate_cache"].boolOrNull()
        val separateCamel = raw["separateCache"].boolOrNull()
        if (separateSnake == true || separateCamel == true) return "exclusive"
        if (separateSnake == false || separateCamel == false) return "inclusive"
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

    fun cacheModeToHint(mode: String): String? = when (mode) {
        "exclusive" -> "anthropic"
        "inclusive" -> "openai"
        else -> null
    }

    fun inferNestedCacheMode(vararg sources: JsonElement?): String {
        var seenExclusive = false
        var seenInclusive = false
        fun inspect(raw: JsonElement?, keyHint: String? = null) {
            val mode = resolveCacheAccountingMode(raw.objOrNull() ?: buildJsonObject {}, keyHint)
            if (mode == "exclusive") {
                seenExclusive = true
            } else if (mode == "inclusive") {
                seenInclusive = true
            }
        }
        for (src in sources) {
            when (src) {
                is JsonArray -> src.forEach { inspect(it) }
                is JsonObject -> src.entries.forEach { (k, v) -> inspect(v, k) }
                else -> Unit
            }
        }
        return when {
            seenExclusive && seenInclusive -> "mixed"
            seenExclusive -> "exclusive"
            seenInclusive -> "inclusive"
            else -> "unknown"
        }
    }

    fun sumBucketTotals(buckets: List<JsonObject>): Double? {
        var acc: Double? = null
        for (bucket in buckets) {
            acc = addOptionalMetric(acc, firstOptNum(bucket, "totalTokens"))
        }
        return acc
    }

    fun resolveAggregatedTotalTokens(
        raw: JsonObject,
        input: Double?,
        output: Double?,
        cacheRead: Double?,
        cacheWrite: Double?,
        baseHint: String?,
        nestedMode: String,
        nestedTotal: Double?,
        requireTokenMetric: Boolean = false,
    ): Double? {
        firstOptNum(raw, "total_tokens", "totalTokens", "tokens")?.let { return it }
        val baseMode = resolveCacheAccountingMode(raw, baseHint)
        val hasTokenMetric = input != null || output != null || cacheRead != null || cacheWrite != null
        if (baseMode == "unknown" && nestedMode == "mixed" && nestedTotal != null && (!requireTokenMetric || hasTokenMetric)) {
            return nestedTotal
        }
        val effectiveHint = if (baseMode == "unknown") cacheModeToHint(nestedMode) ?: baseHint else baseHint
        return resolveOptionalUsageTotalTokens(raw, input, output, cacheRead, cacheWrite, effectiveHint)
    }

    fun resolveUsageTotalTokens(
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

    fun resolveOptionalUsageTotalTokens(
        raw: JsonObject,
        input: Double?,
        output: Double?,
        cacheRead: Double?,
        cacheWrite: Double? = null,
        contextHint: String? = null,
    ): Double? {
        firstOptNum(raw, "total_tokens", "totalTokens", "tokens")?.let { return it }
        if (input == null && output == null && cacheRead == null && cacheWrite == null) return null
        return resolveUsageTotalTokens(raw, input ?: 0.0, output ?: 0.0, cacheRead ?: 0.0, cacheWrite ?: 0.0, contextHint)
    }

    fun addOptionalMetric(acc: Double?, next: Double?): Double? =
        if (next == null) acc else (acc ?: 0.0) + next

    fun firstNonEmptyStr(o: JsonObject, vararg keys: String): String? {
        for (k in keys) {
            val v = o[k].strOrNull()?.trim()
            if (!v.isNullOrEmpty()) return v
        }
        return null
    }

    fun firstOptNum(o: JsonObject, vararg keys: String): Double? {
        for (k in keys) {
            val el = o[k] as? JsonPrimitive ?: continue
            val n = if (el.isString) el.content.trim().takeIf { it.isNotEmpty() }?.toDoubleOrNull() else el.doubleOrNull
            if (n != null && n.isFinite()) return n
        }
        return null
    }
}
