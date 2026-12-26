package dev.tanner.osmat.security

import dev.tanner.osmat.keepalive.HttpOriginGuard

/**
 * Cohesive persistence helpers for [SecureConfigStore.MagpiePluginConfig].
 * Keeps origin-bound credential clearing and sanitization isolated from [SecureConfigStore]
 * without altering any config lifecycle semantics.
 *
 * Author: Tanner
 */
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
    ) {
        fun allKeys(): Array<String> = arrayOf(
            primaryBaseUrl, enabled, reusePrimary, baseUrl, apiKey,
            cfId, cfSecret, pinnedAccount, mcpServers, credentialOrigin,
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
        val reusePrimary = getSecret(keys.reusePrimary) != "false"
        val baseUrl = HttpOriginGuard.stripEmbeddedUrlCredentials(getSecret(keys.baseUrl).orEmpty())
        val apiKey = getSecret(keys.apiKey)?.trim().orEmpty()
        val cfClientId = getSecret(keys.cfId)?.trim().orEmpty()
        val cfClientSecret = getSecret(keys.cfSecret)?.trim().orEmpty()
        val rawCredOrigin = getSecret(keys.credentialOrigin)
        val hasStoredCreds = apiKey.isNotEmpty() || cfClientId.isNotEmpty() || cfClientSecret.isNotEmpty()
        val credOrigin = when {
            rawCredOrigin != null -> HttpOriginGuard.extractNormalizedOrigin(rawCredOrigin)
            hasStoredCreds -> {
                val primaryBase = getSecret(keys.primaryBaseUrl)?.trim().orEmpty()
                HttpOriginGuard.extractNormalizedOrigin(resolveEffectiveMagpieUrl(reusePrimary, baseUrl, primaryBase))
            }
            else -> ""
        }
        return SecureConfigStore.MagpiePluginConfig(
            enabled = getSecret(keys.enabled) == "true",
            reusePrimaryEndpoint = reusePrimary,
            baseUrl = baseUrl,
            apiKey = apiKey,
            cfClientId = cfClientId,
            cfClientSecret = cfClientSecret,
            pinnedAccount = getSecret(keys.pinnedAccount)?.trim().orEmpty(),
            enabledMcpServers = getSecret(keys.mcpServers)
                .orEmpty()
                .split(',')
                .map { it.trim() }
                .filter { it.isNotEmpty() }
                .distinct(),
            credentialOrigin = credOrigin,
        )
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
    ): SecureConfigStore.MagpiePluginConfig {
        val prevCfg = readConfig(getSecret, keys)
        val primaryBaseUrl = getSecret(keys.primaryBaseUrl)?.trim().orEmpty()
        val prevOrigin = HttpOriginGuard.extractNormalizedOrigin(
            resolveEffectiveMagpieUrl(prevCfg.reusePrimaryEndpoint, prevCfg.baseUrl, primaryBaseUrl),
        )
        val nextReuse = reusePrimaryEndpoint ?: prevCfg.reusePrimaryEndpoint
        val nextBaseUrl = baseUrl?.trim() ?: prevCfg.baseUrl
        val nextOrigin = HttpOriginGuard.extractNormalizedOrigin(
            resolveEffectiveMagpieUrl(nextReuse, nextBaseUrl, primaryBaseUrl),
        )
        val originChanged = prevOrigin != nextOrigin
        val credOriginChanged = prevCfg.credentialOrigin.isNotEmpty() && prevCfg.credentialOrigin != nextOrigin
        val clearStaleCreds = originChanged || credOriginChanged
        val enablingReusePrimary = nextReuse && !prevCfg.reusePrimaryEndpoint

        val effKey = unmaskedSecret(apiKey)
        val effCf = unmaskedSecret(cfClientSecret)

        // Wipe credentials BEFORE persisting the new URL whenever the effective origin changes.
        if (clearStaleCreds) {
            removeSecret(keys.apiKey)
            removeSecret(keys.cfSecret)
            removeSecret(keys.cfId)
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

        val hasStoredCreds = !getSecret(keys.apiKey).isNullOrBlank() ||
            !getSecret(keys.cfId).isNullOrBlank() ||
            !getSecret(keys.cfSecret).isNullOrBlank()
        if (hasStoredCreds && nextOrigin.isNotEmpty()) {
            putSecret(keys.credentialOrigin, nextOrigin)
        } else {
            removeSecret(keys.credentialOrigin)
        }

        pinnedAccount?.let { putSecret(keys.pinnedAccount, it.trim().take(120)) }
        enabledMcpServers?.let { list ->
            val safe = list.map { it.trim() }.filter { it.matches(Regex("^[A-Za-z0-9_-]{1,48}$")) }.distinct()
            putSecret(keys.mcpServers, safe.joinToString(","))
        }
        return readConfig(getSecret, keys)
    }
}
