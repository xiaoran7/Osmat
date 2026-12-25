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
data class StoredModelProfile(
    val id: String,
    val name: String,
    val presetId: String = "custom",
    val baseUrl: String = "",
    val apiKey: String = "",
    val defaultModelId: String = "",
    val updatedAt: String = "",
)

data class ModelProfilePatch(
    val id: String,
    val name: String? = null,
    val presetId: String? = null,
    val baseUrl: String? = null,
    val apiKey: String? = null,
    val clearApiKey: Boolean = false,
    val copyKeyFromProfileId: String? = null,
    val defaultModelId: String? = null,
    val updatedAt: String? = null,
)

object GatewayModelProfiles {
    const val MIGRATED_PROFILE_ID = "profile_migrated_default"
    private const val MAX_PROFILES = 32
    private val VALID_PRESETS = setOf(
        "openai", "anthropic", "gemini", "deepseek", "openrouter", "ollama", "lmstudio", "custom",
    )
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    private fun cleanLine(raw: String?): String =
        raw?.replace("\r", "")?.replace("\n", "")?.trim().orEmpty()

    fun hasValidOrigin(rawUrl: String?): Boolean =
        !HttpOriginGuard.hasEmbeddedUrlCredentials(rawUrl) &&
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
            val rawBaseUrl = cleanLine(item.baseUrl)
            val baseUrl = HttpOriginGuard.stripEmbeddedUrlCredentials(rawBaseUrl)
            val presetId = normalizePresetId(item.presetId, baseUrl)
            val apiKey = if (hasValidOrigin(rawBaseUrl)) cleanLine(item.apiKey) else ""
            list.add(
                StoredModelProfile(
                    id = id,
                    name = cleanLine(item.name).ifEmpty { defaultProfileName(presetId, baseUrl) },
                    presetId = presetId,
                    baseUrl = baseUrl,
                    apiKey = apiKey,
                    defaultModelId = cleanLine(item.defaultModelId),
                    updatedAt = cleanLine(item.updatedAt),
                ),
            )
            if (list.size >= MAX_PROFILES) break
        }

        val rawFallbackBase = cleanLine(fallbackBaseUrl)
        val cleanFallbackBase = HttpOriginGuard.stripEmbeddedUrlCredentials(rawFallbackBase)
        val cleanFallbackKey = if (hasValidOrigin(rawFallbackBase)) cleanLine(fallbackApiKey) else ""
        val cleanFallbackModel = cleanLine(fallbackModel)
        if (list.isEmpty() && (cleanFallbackBase.isNotBlank() || cleanFallbackKey.isNotBlank() || cleanFallbackModel.isNotBlank())) {
            val presetId = inferPresetId(cleanFallbackBase)
            list.add(
                StoredModelProfile(
                    id = MIGRATED_PROFILE_ID,
                    name = defaultProfileName(presetId, cleanFallbackBase),
                    presetId = presetId,
                    baseUrl = cleanFallbackBase,
                    apiKey = cleanFallbackKey,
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
            val rawBaseUrl = if (item.baseUrl != null) cleanLine(item.baseUrl) else prev?.baseUrl.orEmpty()
            val baseUrl = HttpOriginGuard.stripEmbeddedUrlCredentials(rawBaseUrl)
            val presetId = normalizePresetId(item.presetId ?: prev?.presetId, baseUrl)
            val name = cleanLine(item.name).ifEmpty { prev?.name.orEmpty().ifEmpty { defaultProfileName(presetId, baseUrl) } }
            val defaultModelId = if (item.defaultModelId != null) cleanLine(item.defaultModelId) else prev?.defaultModelId.orEmpty()

            val rawIncomingKey = cleanLine(item.apiKey)
            val hasExplicitNewKey = rawIncomingKey.isNotEmpty() && !LoopbackHttpSupport.isMaskedSecretPlaceholder(rawIncomingKey)
            val prevKey = prev?.apiKey.orEmpty()

            val hasValidTargetOrigin = hasValidOrigin(rawBaseUrl)
            val apiKey = when {
                item.clearApiKey || !hasValidTargetOrigin -> ""
                hasExplicitNewKey -> rawIncomingKey
                prevKey.isNotEmpty() -> {
                    val sameOrigin = prev != null && HttpOriginGuard.isSameOrigin(prev.baseUrl, baseUrl)
                    if (sameOrigin) prevKey else ""
                }
                !item.copyKeyFromProfileId.isNullOrBlank() -> {
                    val src = existingById[cleanLine(item.copyKeyFromProfileId)]
                    val srcKey = src?.apiKey.orEmpty()
                    val sameOrigin = src != null && HttpOriginGuard.isSameOrigin(src.baseUrl, baseUrl)
                    if (srcKey.isNotEmpty() && sameOrigin) srcKey else ""
                }
                else -> ""
            }

            next.add(
                StoredModelProfile(
                    id = id,
                    name = name,
                    presetId = presetId,
                    baseUrl = baseUrl,
                    apiKey = apiKey,
                    defaultModelId = defaultModelId,
                    updatedAt = cleanLine(item.updatedAt).ifEmpty { prev?.updatedAt.orEmpty().ifEmpty { nowIso } },
                ),
            )
            if (next.size >= MAX_PROFILES) break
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
        val rawBase = cleanLine(baseUrl)
        val cleanBase = HttpOriginGuard.stripEmbeddedUrlCredentials(rawBase)
        val cleanKey = if (hasValidOrigin(rawBase)) cleanLine(apiKey) else ""
        list[idx] = target.copy(
            baseUrl = cleanBase,
            apiKey = cleanKey,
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
            add(
                buildJsonObject {
                    put("id", p.id)
                    put("name", p.name)
                    put("presetId", p.presetId)
                    put("baseUrl", HttpOriginGuard.stripEmbeddedUrlCredentials(p.baseUrl))
                    put("apiKey", "")
                    put("hasApiKey", p.apiKey.isNotBlank())
                    put("apiKeyMasked", maskKey(p.apiKey))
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
            out.add(
                ModelProfilePatch(
                    id = id,
                    name = (obj["name"] as? JsonPrimitive)?.contentOrNull,
                    presetId = (obj["presetId"] as? JsonPrimitive)?.contentOrNull,
                    baseUrl = (obj["baseUrl"] as? JsonPrimitive)?.contentOrNull,
                    apiKey = (obj["apiKey"] as? JsonPrimitive)?.contentOrNull,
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
        val id = cleanLine(profileId)
        if (id.isEmpty()) return null
        val profile = profiles.firstOrNull { it.id == id } ?: return ""
        if (profile.apiKey.isBlank()) return ""
        if (!HttpOriginGuard.isSameOrigin(effectiveBase, profile.baseUrl)) {
            return ""
        }
        return profile.apiKey
    }

    data class ResolvedProfileSave(
        val profiles: List<StoredModelProfile>,
        val activeId: String,
        val activeBaseUrl: String,
        val activeApiKey: String,
        val activeDefaultModel: String,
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
        return ResolvedProfileSave(
            profiles = nextList,
            activeId = nextActiveId,
            activeBaseUrl = active?.baseUrl.orEmpty(),
            activeApiKey = active?.apiKey.orEmpty(),
            activeDefaultModel = active?.defaultModelId.orEmpty(),
        )
    }

    fun shouldClearBoundMagpieCredentials(
        prevPrimaryBase: String,
        nextPrimaryBase: String,
        reusePrimaryEndpoint: Boolean,
        magpieBaseUrl: String,
        credentialOrigin: String,
    ): Boolean {
        if (!reusePrimaryEndpoint) return false
        if (prevPrimaryBase.isEmpty() || HttpOriginGuard.isSameOrigin(prevPrimaryBase, nextPrimaryBase)) return false
        val oldOrigin = HttpOriginGuard.extractNormalizedOrigin(prevPrimaryBase)
        val prevEffective = if (magpieBaseUrl.isBlank()) prevPrimaryBase else magpieBaseUrl
        val nextEffective = if (magpieBaseUrl.isBlank()) nextPrimaryBase else magpieBaseUrl
        val prevMagpieOrigin = HttpOriginGuard.extractNormalizedOrigin(prevEffective)
        val nextMagpieOrigin = HttpOriginGuard.extractNormalizedOrigin(nextEffective)
        return magpieBaseUrl.isBlank() ||
            (oldOrigin.isNotEmpty() && credentialOrigin == oldOrigin) ||
            prevMagpieOrigin != nextMagpieOrigin
    }

    data class UnifiedGatewayEndpoint(
        val profiles: List<StoredModelProfile>,
        val activeId: String,
        val apiBaseUrl: String,
        val apiKey: String,
        val defaultModel: String,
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
            )
        }
        val rawBase = cleanLine(fallbackBaseUrl)
        val cleanBase = HttpOriginGuard.stripEmbeddedUrlCredentials(rawBase)
        val cleanKey = if (hasValidOrigin(rawBase)) cleanLine(fallbackApiKey) else ""
        return UnifiedGatewayEndpoint(
            profiles = profiles,
            activeId = resolvedActiveId,
            apiBaseUrl = cleanBase,
            apiKey = cleanKey,
            defaultModel = cleanLine(fallbackModel),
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
        }
    }
}
