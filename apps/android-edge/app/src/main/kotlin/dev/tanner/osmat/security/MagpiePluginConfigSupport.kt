package dev.tanner.osmat.security

import dev.tanner.osmat.keepalive.HttpOriginGuard

/**
 * Cohesive persistence helpers for [SecureConfigStore.MagpiePluginConfig].
 * Keeps origin-bound credential clearing and sanitization isolated from [SecureConfigStore]
 * without altering any config lifecycle semantics.
 *
 * Author: Tanner
 */
class MagpieOriginChangedException(
    message: String = "Primary endpoint origin changed; confirm the Magpie endpoint before updating credentials.",
) : IllegalStateException(message)

internal object MagpiePluginConfigSupport {
    data class SecretKeys(
        val primaryBaseUrl: String,
        val enabled: String,
        val reusePrimary: String,
        val baseUrl: String,
        val apiKey: String,
        val cfId: String,
        val cfSecret: String,
        val pinnedAccount: String,
        val mcpServers: String,
        val credentialOrigin: String,
        val boundOrigin: String,
    ) {
        fun allKeys(): Array<String> = arrayOf(
            primaryBaseUrl, enabled, reusePrimary, baseUrl, apiKey,
            cfId, cfSecret, pinnedAccount, mcpServers, credentialOrigin, boundOrigin,
        )
    }

    private fun resolveEffectiveMagpieUrl(
        reusePrimary: Boolean,
        customBaseUrl: String,
        primaryBaseUrl: String,
    ): String = if (reusePrimary) primaryBaseUrl.trim() else customBaseUrl.trim()

    private fun updateSecretField(
        putSecret: (String, String) -> Unit,
        removeSecret: (String) -> Unit,
        key: String,
        candidate: String?,
        forceClear: Boolean,
    ) {
        if (forceClear) removeSecret(key) else if (!candidate.isNullOrBlank()) putSecret(key, candidate.trim())
    }

    fun readConfig(
        getSecret: (String) -> String?,
        keys: SecretKeys,
    ): SecureConfigStore.MagpiePluginConfig {
        val enabled = getSecret(keys.enabled) == "true"
        val reusePrimary = getSecret(keys.reusePrimary) != "false"
        val baseUrl = HttpOriginGuard.stripEmbeddedUrlCredentials(getSecret(keys.baseUrl).orEmpty())
        val apiKey = getSecret(keys.apiKey)?.trim().orEmpty()
        val cfClientId = getSecret(keys.cfId)?.trim().orEmpty()
        val cfClientSecret = getSecret(keys.cfSecret)?.trim().orEmpty()
        val pinnedAccount = getSecret(keys.pinnedAccount)?.trim().orEmpty()
        val rawCredOrigin = getSecret(keys.credentialOrigin)
        val hasStoredCreds = apiKey.isNotEmpty() || cfClientId.isNotEmpty() || cfClientSecret.isNotEmpty() || pinnedAccount.isNotEmpty()
        var cachedPrimaryBase: String? = null
        fun readPrimaryBase(): String = cachedPrimaryBase ?: getSecret(keys.primaryBaseUrl)?.trim().orEmpty().also { cachedPrimaryBase = it }
        val credOrigin = when {
            rawCredOrigin != null -> HttpOriginGuard.extractNormalizedOrigin(rawCredOrigin)
            hasStoredCreds -> HttpOriginGuard.extractNormalizedOrigin(resolveEffectiveMagpieUrl(reusePrimary, baseUrl, readPrimaryBase()))
            else -> ""
        }
        val rawBoundOrigin = getSecret(keys.boundOrigin)
        val boundOrigin = when {
            rawBoundOrigin != null -> HttpOriginGuard.extractNormalizedOrigin(rawBoundOrigin)
            credOrigin.isNotEmpty() -> credOrigin
            enabled -> HttpOriginGuard.extractNormalizedOrigin(resolveEffectiveMagpieUrl(reusePrimary, baseUrl, readPrimaryBase()))
            else -> ""
        }
        return SecureConfigStore.MagpiePluginConfig(
            enabled = enabled,
            reusePrimaryEndpoint = reusePrimary,
            baseUrl = baseUrl,
            apiKey = apiKey,
            cfClientId = cfClientId,
            cfClientSecret = cfClientSecret,
            pinnedAccount = pinnedAccount,
            enabledMcpServers = getSecret(keys.mcpServers)
                .orEmpty()
                .split(',')
                .map { it.trim() }
                .filter { it.isNotEmpty() }
                .distinct(),
            credentialOrigin = credOrigin,
            boundOrigin = boundOrigin,
        )
    }

    fun handlePrimaryOriginChange(
        getSecret: (String) -> String?,
        putSecret: (String, String) -> Unit,
        removeSecret: (String) -> Unit,
        keys: SecretKeys,
        prevPrimaryBase: String,
        nextBase: String,
    ): Boolean {
        val prevOrigin = HttpOriginGuard.extractNormalizedOrigin(prevPrimaryBase)
        val nextOrigin = HttpOriginGuard.extractNormalizedOrigin(nextBase)
        if (prevPrimaryBase.isEmpty()) {
            if (nextOrigin.isNotEmpty()) {
                val current = readConfig(getSecret, keys)
                if (current.reusePrimaryEndpoint && getSecret(keys.boundOrigin) == null) {
                    putSecret(keys.boundOrigin, "")
                }
            }
            return false
        }
        val changed = !HttpOriginGuard.isSameOrigin(prevPrimaryBase, nextBase)
        if (!changed) return false
        val current = readConfig(getSecret, keys)
        if (current.reusePrimaryEndpoint) {
            if (getSecret(keys.boundOrigin) == null) {
                val priorBound = current.boundOrigin.ifEmpty {
                    if (current.enabled && prevOrigin.isNotEmpty()) prevOrigin else ""
                }
                putSecret(keys.boundOrigin, priorBound)
            }
            removeSecret(keys.apiKey)
            removeSecret(keys.cfId)
            removeSecret(keys.cfSecret)
            removeSecret(keys.pinnedAccount)
            removeSecret(keys.credentialOrigin)
        }
        return true
    }

    fun saveConfig(
        getSecret: (String) -> String?,
        putSecret: (String, String) -> Unit,
        removeSecret: (String) -> Unit,
        unmaskedSecret: (String?) -> String?,
        keys: SecretKeys,
        enabled: Boolean?,
        reusePrimaryEndpoint: Boolean?,
        baseUrl: String?,
        apiKey: String?,
        clearApiKey: Boolean,
        cfClientId: String?,
        cfClientSecret: String?,
        clearCfSecret: Boolean,
        pinnedAccount: String?,
        enabledMcpServers: List<String>?,
        pinnedAccountExplicit: Boolean = false,
    ): SecureConfigStore.MagpiePluginConfig {
        val prevCfg = readConfig(getSecret, keys)
        val primaryBaseUrl = getSecret(keys.primaryBaseUrl)?.trim().orEmpty()
        val prevOrigin = HttpOriginGuard.extractNormalizedOrigin(
            resolveEffectiveMagpieUrl(prevCfg.reusePrimaryEndpoint, prevCfg.baseUrl, primaryBaseUrl),
        )
        val nextEnabled = enabled ?: prevCfg.enabled
        val nextReuse = reusePrimaryEndpoint ?: prevCfg.reusePrimaryEndpoint
        val hasEndpointPatch = reusePrimaryEndpoint != null || baseUrl != null
        val nextBaseUrl = baseUrl?.trim() ?: prevCfg.baseUrl
        val nextOrigin = HttpOriginGuard.extractNormalizedOrigin(
            resolveEffectiveMagpieUrl(nextReuse, nextBaseUrl, primaryBaseUrl),
        )
        val rebindOrigin = !nextReuse || (nextEnabled && (hasEndpointPatch || prevCfg.boundOrigin.isEmpty()))
        val originChanged = prevOrigin != nextOrigin
        val credOriginChanged = prevCfg.credentialOrigin.isNotEmpty() && prevCfg.credentialOrigin != nextOrigin
        val clearStaleCreds = rebindOrigin && (originChanged || credOriginChanged)
        val enablingReusePrimary = nextReuse && !prevCfg.reusePrimaryEndpoint

        val effKey = unmaskedSecret(apiKey)
        val effCf = unmaskedSecret(cfClientSecret)
        val cleanPinned = pinnedAccount?.replace("\r", "")?.replace("\n", "")?.trim()?.take(120)
        val hasCredentialPatch = !effKey.isNullOrBlank() ||
            clearApiKey ||
            cfClientId != null ||
            !effCf.isNullOrBlank() ||
            clearCfSecret ||
            cleanPinned != null
        val originMatchesTarget = rebindOrigin || prevCfg.boundOrigin == nextOrigin
        if (hasCredentialPatch && !originMatchesTarget) {
            throw MagpieOriginChangedException()
        }

        // Wipe credentials BEFORE persisting the new URL whenever the effective origin changes.
        if (clearStaleCreds) {
            removeSecret(keys.apiKey)
            removeSecret(keys.cfSecret)
            removeSecret(keys.cfId)
            removeSecret(keys.pinnedAccount)
            removeSecret(keys.credentialOrigin)
        }

        enabled?.let { putSecret(keys.enabled, if (it) "true" else "false") }
        reusePrimaryEndpoint?.let { putSecret(keys.reusePrimary, if (it) "true" else "false") }
        baseUrl?.let { putSecret(keys.baseUrl, it.trim()) }

        if (clearStaleCreds) {
            if (!clearApiKey && !effKey.isNullOrBlank()) putSecret(keys.apiKey, effKey.trim())
            if (!cfClientId.isNullOrBlank()) putSecret(keys.cfId, cfClientId.trim())
            if (!clearCfSecret && !effCf.isNullOrBlank()) putSecret(keys.cfSecret, effCf.trim())
        } else {
            val clearKeyOnReuse = enablingReusePrimary && effKey.isNullOrBlank()
            updateSecretField(putSecret, removeSecret, keys.apiKey, effKey, clearApiKey || clearKeyOnReuse)
            cfClientId?.let { putSecret(keys.cfId, it.trim()) }
            updateSecretField(putSecret, removeSecret, keys.cfSecret, effCf, clearCfSecret)
        }

        if (clearStaleCreds) {
            if (cleanPinned != null && cleanPinned.isNotEmpty() &&
                (pinnedAccountExplicit || cleanPinned != prevCfg.pinnedAccount.trim())
            ) {
                putSecret(keys.pinnedAccount, cleanPinned)
            }
        } else if (cleanPinned != null) {
            if (cleanPinned.isEmpty()) {
                removeSecret(keys.pinnedAccount)
            } else {
                putSecret(keys.pinnedAccount, cleanPinned)
            }
        }

        val hasStoredCreds = !getSecret(keys.apiKey).isNullOrBlank() ||
            !getSecret(keys.cfId).isNullOrBlank() ||
            !getSecret(keys.cfSecret).isNullOrBlank() ||
            !getSecret(keys.pinnedAccount).isNullOrBlank()
        if (originMatchesTarget) {
            if (hasStoredCreds && nextOrigin.isNotEmpty()) {
                putSecret(keys.credentialOrigin, nextOrigin)
            } else {
                removeSecret(keys.credentialOrigin)
            }
        }
        if (rebindOrigin) {
            putSecret(keys.boundOrigin, nextOrigin)
        }

        enabledMcpServers?.let { list ->
            val safe = list.map { it.trim() }.filter { it.matches(Regex("^[A-Za-z0-9_-]{1,48}$")) }.distinct()
            putSecret(keys.mcpServers, safe.joinToString(","))
        }
        return readConfig(getSecret, keys)
    }
}
