package dev.tanner.osmat.security

import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.net.URI
import java.time.Instant

/**
 * Per-profile credential storage, backward-compatible migration, origin-safe merging,
 * and probe key resolution for Android standalone [SecureConfigStore].
 *
 * Author: Tanner
 */
@Serializable
data class StoredModelApiKey(
    val id: String,
    val label: String = "",
    val key: String = "",
    val enabled: Boolean = true,
)

@Serializable
data class StoredModelProfile(
    val id: String,
    val name: String,
    val presetId: String = "custom",
    val baseUrl: String = "",
    val apiKey: String = "",
    val apiKeys: List<StoredModelApiKey> = emptyList(),
    val defaultModelId: String = "",
    val updatedAt: String = "",
)

data class ModelApiKeyPatch(
    val id: String,
    val label: String? = null,
    val key: String? = null,
    val enabled: Boolean? = null,
    val clearKey: Boolean = false,
)

data class ModelProfilePatch(
    val id: String,
    val name: String? = null,
    val presetId: String? = null,
    val baseUrl: String? = null,
    val apiKey: String? = null,
    val apiKeys: List<ModelApiKeyPatch>? = null,
    val clearApiKey: Boolean = false,
    val copyKeyFromProfileId: String? = null,
    val defaultModelId: String? = null,
    val updatedAt: String? = null,
)

object GatewayModelProfiles {
    const val MIGRATED_PROFILE_ID = "profile_migrated_default"
    const val MIGRATED_API_KEY_ID = "key_migrated_default"
    const val MAX_PROFILES = 32
    const val MAX_API_KEYS = 32
    private val VALID_PRESETS = setOf(
        "openai", "anthropic", "gemini", "deepseek", "openrouter", "ollama", "lmstudio", "custom",
    )
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    private fun cleanLine(raw: String?): String =
        raw?.replace("\r", "")?.replace("\n", "")?.trim().orEmpty()

    private fun cleanBaseUrl(raw: String?): String =
        HttpOriginGuard.stripEmbeddedUrlCredentials(raw.orEmpty())

    fun hasValidOrigin(rawUrl: String?): Boolean =
        HttpOriginGuard.extractNormalizedOrigin(rawUrl).isNotEmpty()

    fun inferPresetId(baseUrl: String): String {
        val trimmed = baseUrl.trim().lowercase()
        if (trimmed.isEmpty()) return "custom"
        return try {
            val normalized = if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) trimmed else "https://$trimmed"
            val uri = URI(normalized)
            val host = uri.host?.lowercase().orEmpty()
            val port = uri.port
            when {
                host == "api.openai.com" || host.endsWith(".openai.com") -> "openai"
                host == "api.anthropic.com" || host.endsWith(".anthropic.com") -> "anthropic"
                host == "generativelanguage.googleapis.com" -> "gemini"
                host == "api.deepseek.com" || host.endsWith(".deepseek.com") -> "deepseek"
                host == "openrouter.ai" || host.endsWith(".openrouter.ai") -> "openrouter"
                port == 11434 || host.contains("ollama") -> "ollama"
                port == 1234 || host.contains("lmstudio") -> "lmstudio"
                else -> "custom"
            }
        } catch (_: Throwable) {
            "custom"
        }
    }

    private fun normalizePresetId(raw: String?, baseUrl: String): String {
        val cleaned = cleanLine(raw).lowercase()
        return if (cleaned in VALID_PRESETS) cleaned else inferPresetId(baseUrl)
    }

    private fun defaultProfileName(presetId: String, baseUrl: String): String {
        val label = when (presetId) {
            "openai" -> "OpenAI"
            "anthropic" -> "Anthropic"
            "gemini" -> "Gemini"
            "deepseek" -> "DeepSeek"
            "openrouter" -> "OpenRouter"
            "ollama" -> "Ollama"
            "lmstudio" -> "LM Studio"
            else -> null
        }
        if (label != null) return label
        val trimmed = baseUrl.trim()
        if (trimmed.isNotEmpty()) {
            try {
                val normalized = if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) trimmed else "https://$trimmed"
                val uri = URI(normalized)
                if (!uri.host.isNullOrBlank()) {
                    return if (uri.port > 0) "${uri.host}:${uri.port}" else uri.host
                }
            } catch (_: Throwable) {
                // Ignore malformed URLs
            }
        }
        return "Custom Provider"
    }

    fun decodeStoredProfiles(rawJson: String?): List<StoredModelProfile> {
        if (rawJson.isNullOrBlank()) return emptyList()
        return try {
            json.decodeFromString<List<StoredModelProfile>>(rawJson)
        } catch (_: Throwable) {
            emptyList()
        }
    }

    fun encodeStoredProfiles(profiles: List<StoredModelProfile>): String =
        json.encodeToString(profiles.take(MAX_PROFILES))

    private fun firstEnabledApiKey(apiKeys: List<StoredModelApiKey>): String =
        apiKeys.firstOrNull { it.enabled && it.key.isNotBlank() }?.key?.trim().orEmpty()

    fun enabledApiKeys(apiKeys: List<StoredModelApiKey>): List<String> {
        val out = ArrayList<String>(apiKeys.size)
        val seen = HashSet<String>(apiKeys.size)
        for (entry in apiKeys) {
            if (!entry.enabled) continue
            val trimmed = entry.key.trim()
            if (trimmed.isNotEmpty() && seen.add(trimmed)) {
                out.add(trimmed)
            }
        }
        return out
    }

    fun enabledApiKeysForProfile(profile: StoredModelProfile?): List<String> =
        enabledApiKeys(effectivePool(profile))

    private fun effectivePool(profile: StoredModelProfile?): List<StoredModelApiKey> {
        if (profile == null) return emptyList()
        if (profile.apiKeys.isNotEmpty()) return profile.apiKeys
        val legacy = cleanLine(profile.apiKey)
        return if (legacy.isNotEmpty()) listOf(StoredModelApiKey(id = MIGRATED_API_KEY_ID, key = legacy, enabled = true)) else emptyList()
    }

    private fun normalizeApiKeys(
        rawKeys: List<StoredModelApiKey>,
        legacyApiKey: String,
        validOrigin: Boolean,
    ): List<StoredModelApiKey> {
        if (rawKeys.isNotEmpty()) {
            val out = ArrayList<StoredModelApiKey>(rawKeys.size)
            val seen = HashSet<String>()
            for (entry in rawKeys) {
                val id = cleanLine(entry.id)
                if (id.isEmpty() || !seen.add(id)) continue
                out.add(
                    StoredModelApiKey(
                        id = id,
                        label = cleanLine(entry.label),
                        key = if (validOrigin) cleanLine(entry.key) else "",
                        enabled = entry.enabled,
                    ),
                )
                if (out.size >= MAX_API_KEYS) break
            }
            return out
        }
        val cleanLegacy = if (validOrigin) cleanLine(legacyApiKey) else ""
        return if (cleanLegacy.isNotEmpty()) {
            listOf(StoredModelApiKey(id = MIGRATED_API_KEY_ID, key = cleanLegacy, enabled = true))
        } else {
            emptyList()
        }
    }

    fun normalizeProfiles(
        rawProfiles: List<StoredModelProfile>,
        activeId: String?,
        fallbackBaseUrl: String,
        fallbackApiKey: String,
        fallbackModel: String,
    ): Pair<List<StoredModelProfile>, String> {
        val list = ArrayList<StoredModelProfile>(rawProfiles.size.coerceAtLeast(1))
        val seen = HashSet<String>()
        for (item in rawProfiles) {
            val id = cleanLine(item.id)
            if (id.isEmpty() || !seen.add(id)) continue
            val baseUrl = cleanLine(item.baseUrl)
            val validOrigin = hasValidOrigin(baseUrl)
            val presetId = normalizePresetId(item.presetId, baseUrl)
            val apiKeys = normalizeApiKeys(item.apiKeys, item.apiKey, validOrigin)
            val apiKey = firstEnabledApiKey(apiKeys)
            list.add(
                StoredModelProfile(
                    id = id,
                    name = cleanLine(item.name).ifEmpty { defaultProfileName(presetId, baseUrl) },
                    presetId = presetId,
                    baseUrl = baseUrl,
                    apiKey = apiKey,
                    apiKeys = apiKeys,
                    defaultModelId = cleanLine(item.defaultModelId),
                    updatedAt = cleanLine(item.updatedAt),
                ),
            )
            if (list.size >= MAX_PROFILES) break
        }

        val cleanFallbackBase = cleanLine(fallbackBaseUrl)
        val cleanFallbackKey = if (hasValidOrigin(cleanFallbackBase)) cleanLine(fallbackApiKey) else ""
        val cleanFallbackModel = cleanLine(fallbackModel)
        if (list.isEmpty() && (cleanFallbackBase.isNotBlank() || cleanFallbackKey.isNotBlank() || cleanFallbackModel.isNotBlank())) {
            val presetId = inferPresetId(cleanFallbackBase)
            val migratedKeys = if (cleanFallbackKey.isNotEmpty()) {
                listOf(StoredModelApiKey(id = MIGRATED_API_KEY_ID, key = cleanFallbackKey, enabled = true))
            } else {
                emptyList()
            }
            list.add(
                StoredModelProfile(
                    id = MIGRATED_PROFILE_ID,
                    name = defaultProfileName(presetId, cleanFallbackBase),
                    presetId = presetId,
                    baseUrl = cleanFallbackBase,
                    apiKey = cleanFallbackKey,
                    apiKeys = migratedKeys,
                    defaultModelId = cleanFallbackModel,
                ),
            )
        }

        val reqActive = cleanLine(activeId)
        val resolvedActive = if (reqActive.isNotEmpty() && list.any { it.id == reqActive }) {
            reqActive
        } else {
            list.firstOrNull()?.id.orEmpty()
        }
        return list to resolvedActive
    }

    fun mergeProfilesPatch(
        existing: List<StoredModelProfile>,
        incoming: List<ModelProfilePatch>,
    ): List<StoredModelProfile> {
        val existingById = existing.associateBy { it.id }
        val next = ArrayList<StoredModelProfile>(incoming.size)
        val seen = HashSet<String>()
        val nowIso = Instant.now().toString()

        for (item in incoming) {
            val id = cleanLine(item.id)
            if (id.isEmpty() || !seen.add(id)) continue
            val prev = existingById[id]
            val baseUrl = if (item.baseUrl != null) cleanBaseUrl(item.baseUrl) else prev?.baseUrl.orEmpty()
            val presetId = normalizePresetId(item.presetId ?: prev?.presetId, baseUrl)
            val name = cleanLine(item.name).ifEmpty { prev?.name.orEmpty().ifEmpty { defaultProfileName(presetId, baseUrl) } }
            val defaultModelId = if (item.defaultModelId != null) cleanLine(item.defaultModelId) else prev?.defaultModelId.orEmpty()

            val rawIncomingKey = cleanLine(item.apiKey)
            val hasExplicitNewKey = rawIncomingKey.isNotEmpty() && !LoopbackHttpSupport.isMaskedSecretPlaceholder(rawIncomingKey)
            val hasValidTargetOrigin = hasValidOrigin(baseUrl)
            val samePrevOrigin = prev != null && HttpOriginGuard.isSameOrigin(prev.baseUrl, baseUrl)
            val copySrc = if (!item.copyKeyFromProfileId.isNullOrBlank()) existingById[cleanLine(item.copyKeyFromProfileId)] else null
            val sameCopyOrigin = copySrc != null && HttpOriginGuard.isSameOrigin(copySrc.baseUrl, baseUrl)
            val prevPool = effectivePool(prev)
            val prevPoolById = prevPool.associateBy { it.id }
            val copyPool = if (sameCopyOrigin) effectivePool(copySrc) else emptyList()
            val copyPoolById = copyPool.associateBy { it.id }

            val apiKeys: List<StoredModelApiKey> = when {
                item.clearApiKey || !hasValidTargetOrigin -> emptyList()
                item.apiKeys != null -> {
                    val mergedKeys = ArrayList<StoredModelApiKey>(item.apiKeys.size)
                    val seenKeyIds = HashSet<String>()
                    for (patch in item.apiKeys) {
                        val kid = cleanLine(patch.id)
                        if (kid.isEmpty() || !seenKeyIds.add(kid)) continue
                        val prevEntry = prevPoolById[kid]
                        val copyEntry = if (prevEntry == null) copyPoolById[kid] else null
                        val rawEntryKey = cleanLine(patch.key)
                        val hasExplicitEntryKey = rawEntryKey.isNotEmpty() && !LoopbackHttpSupport.isMaskedSecretPlaceholder(rawEntryKey)
                        val resolvedKey = when {
                            patch.clearKey -> ""
                            hasExplicitEntryKey -> rawEntryKey
                            prevEntry != null && prevEntry.key.isNotEmpty() -> if (samePrevOrigin) prevEntry.key else ""
                            copyEntry != null && copyEntry.key.isNotEmpty() -> if (sameCopyOrigin) copyEntry.key else ""
                            else -> ""
                        }
                        mergedKeys.add(
                            StoredModelApiKey(
                                id = kid,
                                label = patch.label?.let { cleanLine(it) } ?: prevEntry?.label ?: copyEntry?.label.orEmpty(),
                                key = resolvedKey,
                                enabled = patch.enabled ?: prevEntry?.enabled ?: copyEntry?.enabled ?: true,
                            ),
                        )
                        if (mergedKeys.size >= MAX_API_KEYS) break
                    }
                    mergedKeys
                }
                hasExplicitNewKey -> {
                    if (samePrevOrigin && prevPool.isNotEmpty()) {
                        val updated = prevPool.toMutableList()
                        val idx = updated.indexOfFirst { it.enabled }
                        if (idx >= 0) updated[idx] = updated[idx].copy(key = rawIncomingKey)
                        else updated.add(0, StoredModelApiKey(id = MIGRATED_API_KEY_ID, key = rawIncomingKey, enabled = true))
                        updated
                    } else {
                        listOf(StoredModelApiKey(id = MIGRATED_API_KEY_ID, key = rawIncomingKey, enabled = true))
                    }
                }
                prevPool.isNotEmpty() -> if (samePrevOrigin) prevPool else emptyList()
                copyPool.isNotEmpty() -> if (sameCopyOrigin) copyPool else emptyList()
                else -> emptyList()
            }
            val apiKey = firstEnabledApiKey(apiKeys)

            next.add(
                StoredModelProfile(
                    id = id,
                    name = name,
                    presetId = presetId,
                    baseUrl = baseUrl,
                    apiKey = apiKey,
                    apiKeys = apiKeys,
                    defaultModelId = defaultModelId,
                    updatedAt = cleanLine(item.updatedAt).ifEmpty { prev?.updatedAt.orEmpty().ifEmpty { nowIso } },
                ),
            )
        }
        return next
    }

    fun syncLegacyEndpointIntoProfiles(
        existing: List<StoredModelProfile>,
        activeId: String,
        baseUrl: String,
        apiKey: String,
        defaultModel: String,
    ): Pair<List<StoredModelProfile>, String> {
        if (existing.isEmpty()) {
            return normalizeProfiles(emptyList(), "", baseUrl, apiKey, defaultModel)
        }
        val list = existing.toMutableList()
        val idx = list.indexOfFirst { it.id == activeId }.let { if (it >= 0) it else 0 }
        val target = list[idx]
        val cleanBase = cleanLine(baseUrl)
        val cleanKey = if (hasValidOrigin(cleanBase)) cleanLine(apiKey) else ""
        val sameOrigin = HttpOriginGuard.isSameOrigin(target.baseUrl, cleanBase)
        val existingPool = effectivePool(target)
        val nextKeys: List<StoredModelApiKey> = when {
            cleanKey.isEmpty() -> emptyList()
            sameOrigin && existingPool.isNotEmpty() && cleanKey == target.apiKey -> existingPool
            sameOrigin && existingPool.isNotEmpty() -> {
                val updated = existingPool.toMutableList()
                val firstEnabled = updated.indexOfFirst { it.enabled }
                if (firstEnabled >= 0) updated[firstEnabled] = updated[firstEnabled].copy(key = cleanKey)
                else updated.add(0, StoredModelApiKey(id = MIGRATED_API_KEY_ID, key = cleanKey, enabled = true))
                updated
            }
            else -> listOf(StoredModelApiKey(id = MIGRATED_API_KEY_ID, key = cleanKey, enabled = true))
        }
        list[idx] = target.copy(
            baseUrl = cleanBase,
            apiKey = firstEnabledApiKey(nextKeys),
            apiKeys = nextKeys,
            defaultModelId = cleanLine(defaultModel),
            updatedAt = Instant.now().toString(),
        )
        return list to target.id
    }

    fun toPublicProfilesJson(
        profiles: List<StoredModelProfile>,
        maskKey: (String) -> String,
    ): JsonArray = buildJsonArray {
        for (p in profiles) {
            val pool = effectivePool(p)
            val activeKey = firstEnabledApiKey(pool).ifEmpty { p.apiKey }
            add(
                buildJsonObject {
                    put("id", p.id)
                    put("name", p.name)
                    put("presetId", p.presetId)
                    put("baseUrl", cleanBaseUrl(p.baseUrl))
                    put("apiKey", "")
                    put("hasApiKey", activeKey.isNotBlank())
                    put("apiKeyMasked", maskKey(activeKey))
                    put(
                        "apiKeys",
                        buildJsonArray {
                            for (entry in pool) {
                                add(
                                    buildJsonObject {
                                        put("id", entry.id)
                                        put("label", entry.label)
                                        put("enabled", entry.enabled)
                                        put("hasKey", entry.key.isNotBlank())
                                        put("apiKeyMasked", maskKey(entry.key))
                                    },
                                )
                            }
                        },
                    )
                    put("defaultModelId", p.defaultModelId)
                    if (p.updatedAt.isNotBlank()) put("updatedAt", p.updatedAt)
                },
            )
        }
    }

    fun parsePatchesFromJson(element: JsonElement?): List<ModelProfilePatch>? {
        val arr = element as? JsonArray ?: return null
        val out = ArrayList<ModelProfilePatch>(arr.size)
        for (entry in arr) {
            val obj = entry as? JsonObject ?: continue
            val id = cleanLine((obj["id"] as? JsonPrimitive)?.contentOrNull)
            if (id.isEmpty()) continue
            val parsedApiKeys = (obj["apiKeys"] as? JsonArray)?.mapNotNull { kEl ->
                val kObj = kEl as? JsonObject ?: return@mapNotNull null
                val kid = cleanLine((kObj["id"] as? JsonPrimitive)?.contentOrNull)
                if (kid.isEmpty()) return@mapNotNull null
                ModelApiKeyPatch(
                    id = kid,
                    label = (kObj["label"] as? JsonPrimitive)?.contentOrNull,
                    key = (kObj["key"] as? JsonPrimitive)?.contentOrNull,
                    enabled = (kObj["enabled"] as? JsonPrimitive)?.booleanOrNull,
                    clearKey = (kObj["clearKey"] as? JsonPrimitive)?.booleanOrNull == true,
                )
            }
            out.add(
                ModelProfilePatch(
                    id = id,
                    name = (obj["name"] as? JsonPrimitive)?.contentOrNull,
                    presetId = (obj["presetId"] as? JsonPrimitive)?.contentOrNull,
                    baseUrl = (obj["baseUrl"] as? JsonPrimitive)?.contentOrNull,
                    apiKey = (obj["apiKey"] as? JsonPrimitive)?.contentOrNull,
                    apiKeys = parsedApiKeys,
                    clearApiKey = (obj["clearApiKey"] as? JsonPrimitive)?.booleanOrNull == true,
                    copyKeyFromProfileId = (obj["copyKeyFromProfileId"] as? JsonPrimitive)?.contentOrNull,
                    defaultModelId = (obj["defaultModelId"] as? JsonPrimitive)?.contentOrNull,
                    updatedAt = (obj["updatedAt"] as? JsonPrimitive)?.contentOrNull,
                ),
            )
        }
        return out
    }

    /**
     * Returns `null` when [profileId] is omitted/blank (caller may use legacy active fallback),
     * `""` when [profileId] is specified without a usable origin-matching key, or the stored key.
     */
    fun resolveProfileApiKeyForProbe(
        profiles: List<StoredModelProfile>,
        profileId: String?,
        effectiveBase: String,
    ): String? {
        val pool = resolveProfileApiKeyPoolForProbe(profiles, profileId, effectiveBase) ?: return null
        return pool.firstOrNull().orEmpty()
    }

    /**
     * Returns `null` when [profileId] is omitted/blank (caller may use legacy active fallback),
     * `emptyList()` when [profileId] is specified without usable origin-matching keys,
     * or all enabled origin-matching keys for the profile.
     */
    fun resolveProfileApiKeyPoolForProbe(
        profiles: List<StoredModelProfile>,
        profileId: String?,
        effectiveBase: String,
    ): List<String>? {
        val id = cleanLine(profileId)
        if (id.isEmpty()) return null
        val profile = profiles.firstOrNull { it.id == id } ?: return emptyList()
        val pool = enabledApiKeysForProfile(profile)
        if (pool.isEmpty()) return emptyList()
        if (!HttpOriginGuard.isSameOrigin(effectiveBase, profile.baseUrl)) {
            return emptyList()
        }
        return pool
    }

    data class ResolvedProfileSave(
        val profiles: List<StoredModelProfile>,
        val activeId: String,
        val activeBaseUrl: String,
        val activeApiKey: String,
        val activeDefaultModel: String,
        val activeApiKeyPool: List<String> = emptyList(),
    )

    fun resolveProfileSave(
        existing: List<StoredModelProfile>,
        currentActiveId: String,
        incoming: List<ModelProfilePatch>?,
        requestedActiveId: String?,
    ): ResolvedProfileSave {
        val nextList = if (incoming != null) mergeProfilesPatch(existing, incoming) else existing
        val reqId = cleanLine(requestedActiveId)
        val nextActiveId = when {
            reqId.isNotEmpty() && nextList.any { it.id == reqId } -> reqId
            currentActiveId.isNotEmpty() && nextList.any { it.id == currentActiveId } -> currentActiveId
            else -> nextList.firstOrNull()?.id.orEmpty()
        }
        val active = nextList.firstOrNull { it.id == nextActiveId }
        val activePool = enabledApiKeysForProfile(active)
        return ResolvedProfileSave(
            profiles = nextList,
            activeId = nextActiveId,
            activeBaseUrl = active?.baseUrl.orEmpty(),
            activeApiKey = activePool.firstOrNull() ?: active?.apiKey.orEmpty(),
            activeDefaultModel = active?.defaultModelId.orEmpty(),
            activeApiKeyPool = activePool,
        )
    }

    data class UnifiedGatewayEndpoint(
        val profiles: List<StoredModelProfile>,
        val activeId: String,
        val apiBaseUrl: String,
        val apiKey: String,
        val defaultModel: String,
        val apiKeyPool: List<String> = emptyList(),
    )

    fun normalizeUnifiedGatewayEndpoint(
        rawProfiles: List<StoredModelProfile>,
        activeId: String?,
        fallbackBaseUrl: String,
        fallbackApiKey: String,
        fallbackModel: String,
    ): UnifiedGatewayEndpoint {
        val (profiles, resolvedActiveId) = normalizeProfiles(
            rawProfiles, activeId, fallbackBaseUrl, fallbackApiKey, fallbackModel,
        )
        val active = profiles.firstOrNull { it.id == resolvedActiveId }
        if (active != null) {
            return UnifiedGatewayEndpoint(
                profiles = profiles,
                activeId = resolvedActiveId,
                apiBaseUrl = active.baseUrl,
                apiKey = active.apiKey,
                defaultModel = active.defaultModelId,
                apiKeyPool = enabledApiKeysForProfile(active),
            )
        }
        val cleanBase = cleanLine(fallbackBaseUrl)
        val cleanKey = if (hasValidOrigin(cleanBase)) cleanLine(fallbackApiKey) else ""
        return UnifiedGatewayEndpoint(
            profiles = profiles,
            activeId = resolvedActiveId,
            apiBaseUrl = cleanBase,
            apiKey = cleanKey,
            defaultModel = cleanLine(fallbackModel),
            apiKeyPool = if (cleanKey.isNotEmpty()) listOf(cleanKey) else emptyList(),
        )
    }

    internal fun applyProfileGatewaySave(
        current: SecureConfigStore.StandaloneGatewayConfig,
        modelProfiles: List<ModelProfilePatch>?,
        activeModelProfileId: String?,
        wireProtocol: String?,
        startInstruction: String?,
        defaultWireProtocol: String,
        defaultModelId: String,
        putSecret: (String, String) -> Unit,
        removeSecret: (String) -> Unit,
        handleOriginChange: (String) -> Boolean,
        keyProfiles: String,
        keyActiveProfileId: String,
        keyApiBaseUrl: String,
        keyApiKey: String,
        keyWireProtocol: String,
        keyDefaultModel: String,
        keyStartInstruction: String,
    ) {
        val res = resolveProfileSave(current.modelProfiles, current.activeModelProfileId, modelProfiles, activeModelProfileId)
        putSecret(keyProfiles, encodeStoredProfiles(res.profiles))
        putSecret(keyActiveProfileId, res.activeId)
        val originChanged = handleOriginChange(res.activeBaseUrl)
        putSecret(keyApiBaseUrl, res.activeBaseUrl)
        if (res.activeApiKey.isBlank()) removeSecret(keyApiKey) else putSecret(keyApiKey, res.activeApiKey)
        if (wireProtocol != null) putSecret(keyWireProtocol, wireProtocol.trim().ifEmpty { defaultWireProtocol })
        else if (originChanged) putSecret(keyWireProtocol, defaultWireProtocol)
        putSecret(keyDefaultModel, res.activeDefaultModel.ifEmpty { defaultModelId })
        startInstruction?.let { putSecret(keyStartInstruction, it.take(4_000)) }
        clearKeyPoolRuntimeScopes(current.modelProfiles, res.profiles, current.activeModelProfileId, res.activeId)
    }

    private fun clearKeyPoolRuntimeScopes(
        prevProfiles: List<StoredModelProfile>,
        nextProfiles: List<StoredModelProfile>,
        prevActiveId: String,
        nextActiveId: String,
    ) {
        val touchedIds = LinkedHashSet<String>()
        touchedIds.add(prevActiveId)
        touchedIds.add(nextActiveId)
        prevProfiles.forEach { touchedIds.add(it.id) }
        nextProfiles.forEach { touchedIds.add(it.id) }
        for (id in touchedIds) {
            AndroidKeyPoolRuntime.default.clearProfile(id)
        }
    }

    internal fun applyLegacyGatewaySave(
        current: SecureConfigStore.StandaloneGatewayConfig,
        apiBaseUrl: String?,
        hasApiKeyParam: Boolean,
        effKey: String?,
        clearApiKey: Boolean,
        wireProtocol: String?,
        defaultModel: String?,
        startInstruction: String?,
        defaultWireProtocol: String,
        defaultModelId: String,
        putSecret: (String, String) -> Unit,
        removeSecret: (String) -> Unit,
        handleOriginChange: (String) -> Boolean,
        keyProfiles: String,
        keyActiveProfileId: String,
        keyApiBaseUrl: String,
        keyApiKey: String,
        keyWireProtocol: String,
        keyDefaultModel: String,
        keyStartInstruction: String,
    ) {
        val prevPrimaryBase = current.apiBaseUrl
        val originChanged = if (apiBaseUrl != null) handleOriginChange(apiBaseUrl.trim()) else false
        if (wireProtocol != null) putSecret(keyWireProtocol, wireProtocol.trim().ifEmpty { defaultWireProtocol })
        else if (originChanged) putSecret(keyWireProtocol, defaultWireProtocol)
        startInstruction?.let { putSecret(keyStartInstruction, it.take(4_000)) }
        if (apiBaseUrl != null || hasApiKeyParam || defaultModel != null || clearApiKey) {
            val nextBase = apiBaseUrl?.trim() ?: prevPrimaryBase
            val nextModel = defaultModel?.trim()?.ifEmpty { defaultModelId } ?: current.defaultModel
            val canReuseExistingKey = hasValidOrigin(prevPrimaryBase) && HttpOriginGuard.isSameOrigin(prevPrimaryBase, nextBase)
            val candidateKey = when {
                clearApiKey || !hasValidOrigin(nextBase) -> ""
                !effKey.isNullOrBlank() -> effKey.trim()
                canReuseExistingKey -> current.apiKey
                else -> ""
            }
            val (synced, activeId) = syncLegacyEndpointIntoProfiles(
                current.modelProfiles, current.activeModelProfileId, nextBase, candidateKey, nextModel,
            )
            val unified = normalizeUnifiedGatewayEndpoint(synced, activeId, nextBase, candidateKey, nextModel)
            if (apiBaseUrl != null) putSecret(keyApiBaseUrl, unified.apiBaseUrl)
            if (unified.apiKey.isBlank()) removeSecret(keyApiKey) else putSecret(keyApiKey, unified.apiKey)
            if (defaultModel != null) putSecret(keyDefaultModel, unified.defaultModel.ifEmpty { defaultModelId })
            putSecret(keyProfiles, encodeStoredProfiles(unified.profiles))
            putSecret(keyActiveProfileId, unified.activeId)
            clearKeyPoolRuntimeScopes(current.modelProfiles, unified.profiles, current.activeModelProfileId, unified.activeId)
        }
    }
}
