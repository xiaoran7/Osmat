package dev.tanner.osmat.keepalive

import dev.tanner.osmat.security.ApiKeyFailureInfo
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

/**
 * Pure API key-pool failover and secret-collection helpers for [PhoneDirectWireClient].
 * Mirrors `packages/plugins/src/wire-key-pool.ts`: immediate pre-first-delta HTTP 401/429
 * key switching, Retry-After backoff only after exhausting all healthy keys on transient 429,
 * strict no-post-delta failover, and full-pool secret redaction.
 *
 * Author: Tanner
 */
internal object PhoneWireKeyPool {
    private const val DEFAULT_MAX_RETRY_AFTER_MS = 60_000L

    private val EXHAUSTED_QUOTA_REGEX = Regex(
        """\b(?:usage[_ -]?limit[_ -]?(?:reached|exceeded)|insufficient_quota|quota_exceeded|quota_exhausted|billing_hard_limit_reached)\b|(?:hit|reached|exceeded) (?:your |the )?(?:current )?(?:usage limit|quota)\b|额度(?:已)?(?:用尽|耗尽|不足)""",
        RegexOption.IGNORE_CASE,
    )

    fun isQuotaExhausted(rawErr: String): Boolean = EXHAUSTED_QUOTA_REGEX.containsMatchIn(rawErr)

    fun resolveApiKeyCandidates(apiKey: String?, apiKeyPool: List<String>?): List<String> {
        val out = ArrayList<String>()
        val seen = HashSet<String>()
        fun push(raw: String?) {
            val trimmed = raw?.trim().orEmpty()
            if (trimmed.isNotEmpty() && seen.add(trimmed)) {
                out.add(trimmed)
            }
        }
        if (apiKeyPool != null) {
            for (key in apiKeyPool) push(key)
        }
        if (out.isEmpty()) push(apiKey)
        return if (out.isNotEmpty()) out else listOf(apiKey?.trim().orEmpty())
    }

    fun collectPoolSecretsToRedact(apiKey: String?, apiKeyPool: List<String>?): List<String> {
        val out = ArrayList<String>()
        val seen = HashSet<String>()
        fun push(raw: String?) {
            val trimmed = raw?.trim().orEmpty()
            if (trimmed.isNotEmpty() && seen.add(trimmed)) {
                out.add(trimmed)
            }
        }
        push(apiKey)
        if (apiKeyPool != null) {
            for (key in apiKeyPool) push(key)
        }
        return out
    }

    fun parseHeaderRetryAfterMs(
        retryAfterHeader: String?,
        retryAfterMsHeader: String? = null,
        maxRetryAfterMs: Long = DEFAULT_MAX_RETRY_AFTER_MS,
        nowEpochMs: () -> Long = System::currentTimeMillis,
    ): Long? {
        val rawMs = retryAfterMsHeader?.trim().orEmpty()
        if (rawMs.isNotEmpty()) {
            val ms = rawMs.toDoubleOrNull()
            if (ms != null && ms.isFinite() && ms >= 0.0) {
                return Math.round(ms).coerceIn(100L, maxRetryAfterMs)
            }
        }
        val trimmed = retryAfterHeader?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        val secs = trimmed.toDoubleOrNull()
        if (secs != null && secs.isFinite() && secs >= 0.0) {
            return Math.round(secs * 1000.0).coerceIn(100L, maxRetryAfterMs)
        }
        val parsedMs = runCatching {
            ZonedDateTime.parse(trimmed, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()
        }.getOrNull() ?: return null
        return (parsedMs - nowEpochMs()).coerceIn(100L, maxRetryAfterMs)
    }

    sealed interface FailureDecision {
        val failureInfo: ApiKeyFailureInfo?

        data class SwitchKey(override val failureInfo: ApiKeyFailureInfo? = null) : FailureDecision
        data class WaitRetry(val delayMs: Long, override val failureInfo: ApiKeyFailureInfo? = null) : FailureDecision
        data class Abort(override val failureInfo: ApiKeyFailureInfo? = null) : FailureDecision
    }

    class Controller(
        apiKey: String?,
        apiKeyPool: List<String>?,
        private val maxRetries: Int = PhoneWireGeminiAndPayloads.MAX_RETRIES,
    ) {
        val candidates: List<String> = resolveApiKeyCandidates(apiKey, apiKeyPool)
        val maxDispatches: Int = (candidates.size + 1) * (maxRetries + 2)

        private var activeRoundKeys = candidates.toMutableList()
        private var keyIdx = 0
        private var retryRound = 0
        private var retryable429Keys = mutableListOf<String>()
        private var roundRetryDelayMs = 0L

        fun currentKey(): String = activeRoundKeys.getOrNull(keyIdx) ?: candidates.firstOrNull().orEmpty()

        fun currentRetryRound(): Int = retryRound

        fun onHttpFailure(
            status: Int,
            rawErr: String,
            retryAfterHeader: String? = null,
            retryAfterMsHeader: String? = null,
            firstDeltaEmitted: Boolean = false,
            retryableStatuses: Set<Int> = PhoneWireGeminiAndPayloads.RETRYABLE_STATUS_CODES,
            retryDelaysMs: LongArray = PhoneWireGeminiAndPayloads.RETRY_DELAYS_MS,
            maxRetryAfterMs: Long = DEFAULT_MAX_RETRY_AFTER_MS,
        ): FailureDecision {
            if (firstDeltaEmitted) {
                return FailureDecision.Abort()
            }
            val activeKey = currentKey()
            if (status == 401 || status == 429) {
                val quotaExhausted = status == 429 && isQuotaExhausted(rawErr)
                val headerRetryAfterMs = if (status == 429) {
                    parseHeaderRetryAfterMs(retryAfterHeader, retryAfterMsHeader, maxRetryAfterMs)
                } else {
                    null
                }
                val failureInfo = ApiKeyFailureInfo(
                    apiKey = activeKey,
                    statusCode = status,
                    retryAfterMs = headerRetryAfterMs,
                    quotaExhausted = quotaExhausted,
                )
                if (status == 429 && !quotaExhausted) {
                    retryable429Keys.add(activeKey)
                    val delayMs = headerRetryAfterMs ?: retryDelaysMs.getOrElse(retryRound) { 1500L }
                    roundRetryDelayMs = maxOf(roundRetryDelayMs, delayMs)
                }
                if (keyIdx + 1 < activeRoundKeys.size) {
                    keyIdx += 1
                    return FailureDecision.SwitchKey(failureInfo)
                }
                if (retryable429Keys.isNotEmpty() && retryRound < maxRetries) {
                    val delayMs = roundRetryDelayMs
                    activeRoundKeys = retryable429Keys
                    retryable429Keys = mutableListOf()
                    roundRetryDelayMs = 0L
                    keyIdx = 0
                    retryRound += 1
                    return FailureDecision.WaitRetry(delayMs, failureInfo)
                }
                return FailureDecision.Abort(failureInfo)
            }

            if (status in retryableStatuses && retryRound < maxRetries && !isQuotaExhausted(rawErr)) {
                val fallbackMs = retryDelaysMs.getOrElse(retryRound) { 1500L }
                val delayMs = parseHeaderRetryAfterMs(retryAfterHeader, retryAfterMsHeader, maxRetryAfterMs) ?: fallbackMs
                retryRound += 1
                return FailureDecision.WaitRetry(delayMs)
            }
            return FailureDecision.Abort()
        }

        fun onTransientNetworkError(firstDeltaEmitted: Boolean): Pair<Boolean, Int> {
            if (!firstDeltaEmitted && retryRound < maxRetries) {
                val retryIndex = retryRound
                retryRound += 1
                return true to retryIndex
            }
            return false to retryRound
        }
    }
}
