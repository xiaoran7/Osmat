package dev.tanner.osmat.security

import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.LoopbackHttpSupport

/**
 * Failure metadata reported by wire/probe callers when a pooled API key receives HTTP 401 or 429.
 * Author: Tanner
 */
data class ApiKeyFailureInfo(
    val apiKey: String,
    val statusCode: Int,
    val retryAfterMs: Long? = null,
    val quotaExhausted: Boolean = false,
)

/**
 * Resolved candidate key pool and failure callback for a single native request dispatch.
 */
data class KeyPoolRequestSelection(
    val apiKey: String,
    val apiKeyPool: List<String>,
    val onApiKeyFailure: ((ApiKeyFailureInfo) -> Unit)? = null,
)

/**
 * Reusable per-caller key-pool resolver supporting multi-turn rotation and dream eligibility checks.
 */
class CallerKeyPoolResolver(
    private val runtime: AndroidKeyPoolRuntime,
    private val scopeKey: String,
    private val enabledPoolKeys: List<String>,
    private val explicitApiKey: String?,
    private val usesStoredPool: Boolean,
) {
    fun nextSelection(): KeyPoolRequestSelection {
        if (explicitApiKey != null) {
            return KeyPoolRequestSelection(explicitApiKey, listOf(explicitApiKey), null)
        }
        if (!usesStoredPool || enabledPoolKeys.isEmpty()) {
            return KeyPoolRequestSelection("", emptyList(), null)
        }
        val candidates = runtime.selectCandidateKeys(scopeKey, enabledPoolKeys)
        return KeyPoolRequestSelection(
            apiKey = candidates.firstOrNull().orEmpty(),
            apiKeyPool = candidates,
            onApiKeyFailure = { info -> runtime.recordKeyFailure(scopeKey, info.apiKey, info) },
        )
    }

    fun matchesStoredPool(storedCfg: SecureConfigStore.StandaloneGatewayConfig): Boolean {
        if (explicitApiKey == null) return usesStoredPool
        return explicitApiKey == storedCfg.apiKey || explicitApiKey in storedCfg.apiKeyPool
    }
}

/**
 * Android-local Monotonic API Key Pool Runtime (`AndroidKeyPoolRuntime.kt`).
 * Mirrors `apps/server/src/provider-key-pool-runtime.ts`: tracks per-(profileId, origin)
 * round-robin cursors and monotonic cooldown deadlines using `System.nanoTime()`.
 *
 * Author: Tanner
 */
class AndroidKeyPoolRuntime(
    private val nowMs: () -> Long = { System.nanoTime() / 1_000_000L },
    private val rateLimitCooldownMs: Long = DEFAULT_RATE_LIMIT_COOLDOWN_MS,
    private val authOrQuotaCooldownMs: Long = DEFAULT_AUTH_OR_QUOTA_COOLDOWN_MS,
) {
    private class ScopeRuntimeState(
        var cursor: Int = 0,
        val cooldownUntilByKey: HashMap<String, Long> = HashMap(),
    )

    private val lock = Any()
    private val scopes = HashMap<String, ScopeRuntimeState>()

    private fun getOrCreateScopeUnlocked(scopeKey: String): ScopeRuntimeState =
        scopes.getOrPut(scopeKey) { ScopeRuntimeState() }

    /**
     * Returns an ordered candidate list for the next request:
     * - Advances round-robin cursor across healthy (non-cooling) enabled keys.
     * - Skips keys in active cooldown when at least one healthy key is available.
     * - Falls back to cooling keys ordered by earliest expiry only if every key is in cooldown.
     */
    fun selectCandidateKeys(scopeKey: String, enabledKeys: List<String>): List<String> {
        val unique = ArrayList<String>(enabledKeys.size)
        val seen = HashSet<String>(enabledKeys.size)
        for (raw in enabledKeys) {
            val trimmed = raw.trim()
            if (trimmed.isNotEmpty() && seen.add(trimmed)) {
                unique.add(trimmed)
            }
        }
        if (unique.size <= 1) return unique

        synchronized(lock) {
            val now = nowMs()
            val scope = getOrCreateScopeUnlocked(scopeKey)
            val healthy = ArrayList<String>(unique.size)
            val cooling = ArrayList<Pair<String, Long>>()

            for (key in unique) {
                val until = scope.cooldownUntilByKey[key]
                if (until != null && until > now) {
                    cooling.add(key to until)
                } else {
                    if (until != null) scope.cooldownUntilByKey.remove(key)
                    healthy.add(key)
                }
            }

            if (healthy.isNotEmpty()) {
                val start = scope.cursor % healthy.size
                scope.cursor = (scope.cursor + 1) % healthy.size
                return ArrayList<String>(healthy.size).apply {
                    addAll(healthy.subList(start, healthy.size))
                    addAll(healthy.subList(0, start))
                }
            }

            cooling.sortBy { it.second }
            return cooling.map { it.first }
        }
    }

    fun recordKeyFailure(scopeKey: String, apiKey: String, info: ApiKeyFailureInfo) {
        val key = apiKey.trim()
        if (key.isEmpty()) return
        if (info.statusCode != 401 && info.statusCode != 429) return

        val durationMs = when {
            info.statusCode == 401 || info.quotaExhausted -> authOrQuotaCooldownMs
            info.retryAfterMs != null && info.retryAfterMs > 0L ->
                info.retryAfterMs.coerceIn(MIN_COOLDOWN_MS, MAX_COOLDOWN_MS)
            else -> rateLimitCooldownMs
        }

        synchronized(lock) {
            val scope = getOrCreateScopeUnlocked(scopeKey)
            scope.cooldownUntilByKey[key] = nowMs() + durationMs
        }
    }

    fun isKeyCoolingDown(scopeKey: String, apiKey: String): Boolean {
        val key = apiKey.trim()
        if (key.isEmpty()) return false
        synchronized(lock) {
            val scope = scopes[scopeKey] ?: return false
            val until = scope.cooldownUntilByKey[key] ?: return false
            if (until <= nowMs()) {
                scope.cooldownUntilByKey.remove(key)
                return false
            }
            return true
        }
    }

    fun clearScope(scopeKey: String) {
        synchronized(lock) {
            scopes.remove(scopeKey)
        }
    }

    fun clearProfile(profileId: String?) {
        val prefix = "${profileId?.trim()?.ifEmpty { "default" } ?: "default"}::"
        synchronized(lock) {
            val iter = scopes.keys.iterator()
            while (iter.hasNext()) {
                if (iter.next().startsWith(prefix)) iter.remove()
            }
        }
    }

    fun reset() {
        synchronized(lock) {
            scopes.clear()
        }
    }

    companion object {
        const val DEFAULT_RATE_LIMIT_COOLDOWN_MS = 30_000L
        const val DEFAULT_AUTH_OR_QUOTA_COOLDOWN_MS = 5 * 60_000L
        const val MIN_COOLDOWN_MS = 5_000L
        const val MAX_COOLDOWN_MS = 5 * 60_000L

        val default = AndroidKeyPoolRuntime()

        fun buildScopeKey(profileId: String?, endpointBase: String?): String {
            val origin = HttpOriginGuard.extractNormalizedOrigin(endpointBase).ifEmpty { "unknown-origin" }
            val id = profileId?.trim()?.ifEmpty { "default" } ?: "default"
            return "$id::$origin"
        }

        fun enabledKeysFromConfig(cfg: SecureConfigStore.StandaloneGatewayConfig): List<String> =
            if (cfg.apiKeyPool.isNotEmpty()) cfg.apiKeyPool
            else listOfNotNull(cfg.apiKey.trim().takeIf { it.isNotEmpty() })

        fun createCallerResolver(
            storedCfg: SecureConfigStore.StandaloneGatewayConfig,
            resolvedBaseUrl: String,
            rawExplicitApiKey: String?,
            canReuseStoredKey: Boolean,
            runtime: AndroidKeyPoolRuntime = default,
        ): CallerKeyPoolResolver {
            val explicitKey = rawExplicitApiKey?.trim()?.takeIf {
                it.isNotEmpty() && !LoopbackHttpSupport.isMaskedSecretPlaceholder(it)
            }
            val scopeKey = buildScopeKey(storedCfg.activeModelProfileId, resolvedBaseUrl)
            val enabled = if (explicitKey == null && canReuseStoredKey) enabledKeysFromConfig(storedCfg) else emptyList()
            return CallerKeyPoolResolver(
                runtime = runtime,
                scopeKey = scopeKey,
                enabledPoolKeys = enabled,
                explicitApiKey = explicitKey,
                usesStoredPool = explicitKey == null && canReuseStoredKey,
            )
        }

        fun selectForConfig(
            cfg: SecureConfigStore.StandaloneGatewayConfig,
            runtime: AndroidKeyPoolRuntime = default,
        ): KeyPoolRequestSelection = createCallerResolver(
            storedCfg = cfg,
            resolvedBaseUrl = cfg.apiBaseUrl,
            rawExplicitApiKey = null,
            canReuseStoredKey = true,
            runtime = runtime,
        ).nextSelection()
    }
}
