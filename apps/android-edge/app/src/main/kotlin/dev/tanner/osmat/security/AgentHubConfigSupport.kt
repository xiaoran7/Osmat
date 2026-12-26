package dev.tanner.osmat.security

import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.LoopbackHttpSupport

/**
 * Cohesive AgentHub gateway configuration persistence helper.
 *
 * Callers must invoke [read] and [save] under [SecureConfigStore]'s `configLock` so concurrent
 * readers never observe cross-origin or dual-credential (token + cookie) torn snapshots.
 *
 * Author: Tanner
 */
internal object AgentHubConfigSupport {
    private const val KEY_BASE_URL = "agenthub_base_url"
    private const val KEY_TOKEN = "agenthub_token"
    private const val KEY_COOKIE = "agenthub_cookie"
    private const val KEY_CF_ID = "agenthub_cf_id"
    private const val KEY_CF_SECRET = "agenthub_cf_secret"

    val ALL_KEYS = arrayOf(KEY_BASE_URL, KEY_TOKEN, KEY_COOKIE, KEY_CF_ID, KEY_CF_SECRET)

    fun read(getSecret: (String) -> String?): SecureConfigStore.AgentHubGatewayConfig =
        SecureConfigStore.AgentHubGatewayConfig(
            baseUrl = getSecret(KEY_BASE_URL)?.trim().orEmpty(),
            token = getSecret(KEY_TOKEN)?.trim().orEmpty(),
            cookie = getSecret(KEY_COOKIE)?.trim().orEmpty(),
            cfClientId = getSecret(KEY_CF_ID)?.trim().orEmpty(),
            cfClientSecret = getSecret(KEY_CF_SECRET)?.trim().orEmpty(),
        )

    fun save(
        getSecret: (String) -> String?,
        putSecret: (String, String) -> Unit,
        removeSecret: (String) -> Unit,
        baseUrl: String? = null,
        token: String? = null,
        cookie: String? = null,
        cfClientId: String? = null,
        cfClientSecret: String? = null,
        clearAuth: Boolean = false,
        clearCfSecret: Boolean = false,
    ): SecureConfigStore.AgentHubGatewayConfig {
        val prevUrl = getSecret(KEY_BASE_URL)?.trim().orEmpty()
        val originChanged = baseUrl != null && prevUrl.isNotEmpty() && !HttpOriginGuard.isSameOrigin(prevUrl, baseUrl.trim())
        val effToken = token?.takeUnless { LoopbackHttpSupport.isMaskedSecretPlaceholder(it) }
        val effCookie = cookie?.takeUnless { LoopbackHttpSupport.isMaskedSecretPlaceholder(it) }
        val trimmedCfId = cfClientId?.trim()
        val effCf = cfClientSecret?.takeUnless { LoopbackHttpSupport.isMaskedSecretPlaceholder(it) }
        val shouldClearAuth = clearAuth || (originChanged && effToken.isNullOrBlank() && effCookie.isNullOrBlank())
        val shouldClearCf = clearCfSecret || (originChanged && effCf.isNullOrBlank())
        val shouldClearCfId = clearCfSecret ||
            (originChanged && trimmedCfId.isNullOrEmpty()) ||
            (trimmedCfId != null && trimmedCfId.isEmpty())

        // Clear stale credentials BEFORE writing the new base URL or replacement credentials.
        if (shouldClearAuth) {
            removeSecret(KEY_TOKEN)
            removeSecret(KEY_COOKIE)
        } else if (!effToken.isNullOrBlank()) {
            removeSecret(KEY_COOKIE)
            if (originChanged) removeSecret(KEY_TOKEN)
        } else if (!effCookie.isNullOrBlank()) {
            removeSecret(KEY_TOKEN)
            if (originChanged) removeSecret(KEY_COOKIE)
        }
        if (shouldClearCf || (originChanged && !effCf.isNullOrBlank())) {
            removeSecret(KEY_CF_SECRET)
        }
        if (shouldClearCfId || (originChanged && !trimmedCfId.isNullOrEmpty())) {
            removeSecret(KEY_CF_ID)
        }

        baseUrl?.let { putSecret(KEY_BASE_URL, it.trim()) }
        if (!shouldClearAuth) {
            if (!effToken.isNullOrBlank()) putSecret(KEY_TOKEN, effToken.trim())
            else if (!effCookie.isNullOrBlank()) putSecret(KEY_COOKIE, effCookie.trim())
        }
        if (!shouldClearCfId && !trimmedCfId.isNullOrEmpty()) {
            putSecret(KEY_CF_ID, trimmedCfId)
        }
        if (!shouldClearCf && !effCf.isNullOrBlank()) {
            putSecret(KEY_CF_SECRET, effCf.trim())
        }
        return read(getSecret)
    }
}
