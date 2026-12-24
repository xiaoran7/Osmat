package dev.tanner.osmat.security

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.InvalidAlgorithmParameterException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * AES-256-GCM authenticated configuration store + bounded structured local file store (`sessions/`,
 * `MEMORY.md <= 2200 chars`, `USER.md <= 1375 chars`) for Osmat Android Edge.
 *
 * Author: Tanner
 */
class SecureConfigStore private constructor(
    private val keyProvider: () -> SecretKey,
    private val reader: (String) -> String?,
    private val writer: (String, String?) -> Unit,
    val storageDir: File,
    sessionDiskStoreFactory: (File, Json) -> SessionDiskStore = { dir, j -> SessionDiskStore(dir, j) },
) {
    private constructor(appContext: Context, prefs: SharedPreferences) : this(
        keyProvider = { getOrCreateAndroidMasterKey() },
        reader = { k -> prefs.getString(k, null) },
        writer = { k, v -> prefs.edit().apply { if (v == null) remove(k) else putString(k, v) }.apply() },
        storageDir = File(appContext.filesDir, "osmat-store"),
    )

    constructor(context: Context) : this(
        appContext = context.applicationContext,
        prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE),
    )

    constructor(
        secretKey: SecretKey,
        backingMap: MutableMap<String, String> = LinkedHashMap(),
        storageDir: File = Files.createTempDirectory("osmat-jvm-store").toFile(),
    ) : this(
        keyProvider = { secretKey },
        reader = { k -> backingMap[k] },
        writer = { k, v -> if (v == null) backingMap.remove(k) else backingMap[k] = v },
        storageDir = storageDir,
    )

    internal constructor(
        secretKey: SecretKey,
        backingMap: MutableMap<String, String>,
        storageDir: File,
        sessionDiskStoreFactory: (File, Json) -> SessionDiskStore,
    ) : this(
        keyProvider = { secretKey },
        reader = { k -> backingMap[k] },
        writer = { k, v -> if (v == null) backingMap.remove(k) else backingMap[k] = v },
        storageDir = storageDir,
        sessionDiskStoreFactory = sessionDiskStoreFactory,
    )

    data class StandaloneGatewayConfig(
        val apiBaseUrl: String = DEFAULT_API_BASE_URL,
        val apiKey: String = "",
        val wireProtocol: String = DEFAULT_WIRE_PROTOCOL,
        val defaultModel: String = DEFAULT_MODEL_ID,
        val startInstruction: String = "",
        val agentHubBaseUrl: String = "",
        val hasAgentHubAuth: Boolean = false,
        val agentHubTokenMasked: String = "",
        val agentHubAuthFingerprint: String = "",
        val modelProfiles: List<StoredModelProfile> = emptyList(),
        val activeModelProfileId: String = "",
    ) {
        fun toPublicJson(): JsonObject = buildJsonObject {
            put("apiBaseUrl", apiBaseUrl); put("hasApiKey", apiKey.isNotBlank()); put("apiKeyMasked", maskApiKey(apiKey))
            put("wireProtocol", wireProtocol); put("defaultModel", defaultModel); put("startInstruction", startInstruction)
            put("agentHubBaseUrl", agentHubBaseUrl); put("hasAgentHubAuth", hasAgentHubAuth); put("agentHubTokenMasked", agentHubTokenMasked)
            put("agentHubAuthFingerprint", agentHubAuthFingerprint)
            put("modelProfiles", GatewayModelProfiles.toPublicProfilesJson(modelProfiles, ::maskApiKey))
            put("activeModelProfileId", activeModelProfileId)
        }
    }

    data class AgentHubGatewayConfig(
        val baseUrl: String = "",
        val token: String = "",
        val cookie: String = "",
        val cfClientId: String = "",
        val cfClientSecret: String = "",
    ) {
        fun toPublicJson(): JsonObject = buildJsonObject {
            put("agentHubBaseUrl", baseUrl)
            put("hasAgentHubAuth", token.isNotBlank() || cookie.isNotBlank())
            put("agentHubTokenMasked", maskApiKey(token.ifBlank { cookie }))
            put("agentHubAuthFingerprint", computeAgentHubAuthFingerprint(token, cookie))
            put("hasAgentHubCfSecret", cfClientSecret.isNotBlank())
        }
    }

    data class MagpiePluginConfig(
        val enabled: Boolean = false,
        val reusePrimaryEndpoint: Boolean = true,
        val baseUrl: String = "",
        val apiKey: String = "",
        val cfClientId: String = "",
        val cfClientSecret: String = "",
        val pinnedAccount: String = "",
        val enabledMcpServers: List<String> = emptyList(),
        val credentialOrigin: String = "",
    ) {
        fun toPublicJson(
            effectiveBaseUrl: String,
            effectiveApiKey: String,
            effectiveCfClientId: String = cfClientId,
            effectiveHasCfSecret: Boolean = cfClientSecret.isNotBlank(),
        ): JsonObject = buildJsonObject {
            put("enabled", enabled); put("reusePrimaryEndpoint", reusePrimaryEndpoint); put("baseUrl", baseUrl)
            put("effectiveBaseUrl", effectiveBaseUrl); put("hasApiKey", effectiveApiKey.isNotBlank())
            put("apiKeyMasked", maskApiKey(effectiveApiKey)); put("cfClientId", effectiveCfClientId)
            put("hasCfSecret", effectiveHasCfSecret); put("pinnedAccount", pinnedAccount)
            put("enabledMcpServers", buildJsonArray { enabledMcpServers.forEach { add(JsonPrimitive(it)) } })
        }
    }

    @Serializable
    data class StoredToolCall(
        val id: String,
        val name: String,
        val argumentsJson: String = "{}",
        val thoughtSignature: String = "",
    )

    @Serializable
    data class StoredThinkingBlock(val thinking: String = "", val signature: String = "", val redactedData: String = "")

    @Serializable
    data class StoredTodoItem(val id: String, val title: String, val status: String = "pending")

    @Serializable
    data class StoredContext(
        val initialRequest: String = "",
        val tools: List<String> = emptyList(),
        val pcSessions: List<JsonObject> = emptyList(),
    )

    @Serializable
    data class StoredSessionMessage(
        val role: String,
        val content: String,
        val timestampMs: Long = System.currentTimeMillis(),
        val entryId: String = "",
        val thinking: String = "",
        val thinkingBlocks: List<StoredThinkingBlock> = emptyList(),
        val reasoningContent: String = "",
        val toolCalls: List<StoredToolCall> = emptyList(),
        val toolCallId: String = "",
        val toolName: String = "",
        val isError: Boolean = false,
        val durationMs: Long = 0L,
        val imageCount: Int = 0,
        val keepRecentTurns: Int = 2,
        val foldOnly: Boolean = false,
        val retainedTokens: Int = 0,
        val checkpointContext: StoredContext? = null,
    )

    @Serializable
    data class StoredSessionRecord(
        val id: String,
        val title: String,
        val modelId: String = DEFAULT_MODEL_ID,
        val createdAt: Long = System.currentTimeMillis(),
        val updatedAt: Long = System.currentTimeMillis(),
        val messages: List<StoredSessionMessage> = emptyList(),
        val pinned: Boolean = false,
        val archived: Boolean = false,
        val harnessMode: String = "auto",
        val executionPlane: String = "phone-direct-api",
        val strengthProfile: String = "",
        val todos: List<StoredTodoItem> = emptyList(),
        val effort: String = "",
    ) {
        fun toJson(includeEntries: Boolean = true): JsonObject = SessionStoreSupport.sessionRecordToJson(this, includeEntries)
    }

    private val memoryFileLock = Any()
    private val sessionStateLock = Any()
    private val sessionIoLock = Any()
    private val configLock = Any()
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val sessionDiskStore = sessionDiskStoreFactory(storageDir, json)
    // Maps secret key -> (raw AES-GCM ciphertext envelope, decrypted plaintext) for zero-IPC cache hits.
    private val secretCache = ConcurrentHashMap<String, Pair<String, String>>(16)
    private var cachedMemoryMd: String? = null
    private var cachedMemoryStamp: Long = Long.MIN_VALUE
    private var cachedUserMd: String? = null
    private var cachedUserStamp: Long = Long.MIN_VALUE
    @Volatile private var sessionsSnapshot: List<StoredSessionRecord>? = null

    init {
        runCatching { storageDir.mkdirs() }
    }

    fun putSecret(key: String, plaintext: String) {
        val sealed = encryptValue(plaintext, keyProvider(), aad = "$OSMAT_PACKAGE:$key")
        writer(key, sealed)
        secretCache[key] = sealed to plaintext
    }

    fun getSecret(key: String): String? {
        val raw = reader(key) ?: run { secretCache.remove(key); return null }
        secretCache[key]?.takeIf { it.first == raw }?.let { return it.second }
        val decrypted = runCatching { decryptValue(raw, keyProvider(), aad = "$OSMAT_PACKAGE:$key") }.getOrNull()
        if (decrypted != null) secretCache[key] = raw to decrypted
        return decrypted
    }

    fun removeSecret(key: String) {
        secretCache.remove(key)
        writer(key, null)
    }

    fun isHandoffCompleted(): Boolean = getSecret(KEY_HANDOFF_COMPLETED) == "true"

    fun setHandoffCompleted(completed: Boolean) = putSecret(KEY_HANDOFF_COMPLETED, if (completed) "true" else "false")

    private fun unmaskedSecret(raw: String?): String? = raw?.takeUnless { LoopbackHttpSupport.isMaskedSecretPlaceholder(it) }

    private fun hasOriginChanged(prevUrlKey: String, nextUrl: String?): Boolean {
        val prev = getSecret(prevUrlKey)?.trim().orEmpty()
        return nextUrl != null && prev.isNotEmpty() && !HttpOriginGuard.isSameOrigin(prev, nextUrl.trim())
    }

    private fun updateSecretField(key: String, candidate: String?, forceClear: Boolean) {
        if (forceClear) removeSecret(key) else if (!candidate.isNullOrBlank()) putSecret(key, candidate.trim())
    }

    fun getGatewayConfig(): StandaloneGatewayConfig = synchronized(configLock) {
        var rawUrl = getSecret(KEY_API_BASE_URL)?.trim().orEmpty()
        val rawKey = getSecret(KEY_API_KEY).orEmpty()
        var rawModel = getSecret(KEY_DEFAULT_MODEL)?.trim().orEmpty()
        if (getSecret(KEY_LEGACY_DEFAULT_CLEANED) != "true") {
            val isLegacyResidue = rawKey.isBlank() && rawUrl == "http://127.0.0.1:3425" &&
                (rawModel.isEmpty() || rawModel == "anthropic/claude-sonnet-4-5")
            if (isLegacyResidue) {
                removeSecret(KEY_API_BASE_URL); removeSecret(KEY_DEFAULT_MODEL)
                rawUrl = ""; rawModel = ""
            }
            putSecret(KEY_LEGACY_DEFAULT_CLEANED, "true")
        }
        val hub = getAgentHubConfig()
        val (profiles, activeId) = GatewayModelProfiles.normalizeProfiles(
            GatewayModelProfiles.decodeStoredProfiles(getSecret(KEY_MODEL_PROFILES)),
            getSecret(KEY_ACTIVE_MODEL_PROFILE_ID), rawUrl, rawKey, rawModel,
        )
        StandaloneGatewayConfig(
            apiBaseUrl = rawUrl.ifEmpty { DEFAULT_API_BASE_URL },
            apiKey = rawKey,
            wireProtocol = getSecret(KEY_WIRE_PROTOCOL)?.trim()?.ifEmpty { DEFAULT_WIRE_PROTOCOL } ?: DEFAULT_WIRE_PROTOCOL,
            defaultModel = rawModel.ifEmpty { DEFAULT_MODEL_ID },
            startInstruction = getSecret(KEY_START_INSTRUCTION).orEmpty(),
            agentHubBaseUrl = hub.baseUrl,
            hasAgentHubAuth = hub.token.isNotBlank() || hub.cookie.isNotBlank(),
            agentHubTokenMasked = maskApiKey(hub.token.ifBlank { hub.cookie }),
            agentHubAuthFingerprint = computeAgentHubAuthFingerprint(hub.token, hub.cookie),
            modelProfiles = profiles,
            activeModelProfileId = activeId,
        )
    }

    fun resolveProfileApiKeyForProbe(profileId: String?, effectiveBase: String): String? =
        GatewayModelProfiles.resolveProfileApiKeyForProbe(getGatewayConfig().modelProfiles, profileId, effectiveBase)

    fun getAgentHubConfig(): AgentHubGatewayConfig = synchronized(configLock) {
        AgentHubGatewayConfig(
            baseUrl = getSecret(KEY_AGENTHUB_BASE_URL)?.trim().orEmpty(),
            token = getSecret(KEY_AGENTHUB_TOKEN)?.trim().orEmpty(),
            cookie = getSecret(KEY_AGENTHUB_COOKIE)?.trim().orEmpty(),
            cfClientId = getSecret(KEY_AGENTHUB_CF_ID)?.trim().orEmpty(),
            cfClientSecret = getSecret(KEY_AGENTHUB_CF_SECRET)?.trim().orEmpty(),
        )
    }

    fun saveAgentHubConfig(
        baseUrl: String? = null, token: String? = null, cookie: String? = null,
        cfClientId: String? = null, cfClientSecret: String? = null,
        clearAuth: Boolean = false, clearCfSecret: Boolean = false,
    ): AgentHubGatewayConfig = synchronized(configLock) {
        val originChanged = hasOriginChanged(KEY_AGENTHUB_BASE_URL, baseUrl)
        val effToken = unmaskedSecret(token); val effCookie = unmaskedSecret(cookie); val effCf = unmaskedSecret(cfClientSecret)
        baseUrl?.let { putSecret(KEY_AGENTHUB_BASE_URL, it.trim()) }
        if (clearAuth || (originChanged && effToken.isNullOrBlank() && effCookie.isNullOrBlank())) {
            removeSecret(KEY_AGENTHUB_TOKEN); removeSecret(KEY_AGENTHUB_COOKIE)
        } else if (!effToken.isNullOrBlank()) {
            putSecret(KEY_AGENTHUB_TOKEN, effToken.trim())
            removeSecret(KEY_AGENTHUB_COOKIE)
        } else if (!effCookie.isNullOrBlank()) {
            putSecret(KEY_AGENTHUB_COOKIE, effCookie.trim())
            removeSecret(KEY_AGENTHUB_TOKEN)
        }
        cfClientId?.let { putSecret(KEY_AGENTHUB_CF_ID, it.trim()) }
        updateSecretField(KEY_AGENTHUB_CF_SECRET, effCf, clearCfSecret || (originChanged && effCf.isNullOrBlank()))
        getAgentHubConfig()
    }

    fun getMagpiePluginConfig(): MagpiePluginConfig = synchronized(configLock) {
        readMagpiePluginConfigUnlocked()
    }

    private fun readMagpiePluginConfigUnlocked(): MagpiePluginConfig {
        val reusePrimary = getSecret(KEY_MAGPIE_REUSE_PRIMARY) != "false"
        val baseUrl = getSecret(KEY_MAGPIE_BASE_URL)?.trim().orEmpty()
        val apiKey = getSecret(KEY_MAGPIE_API_KEY)?.trim().orEmpty()
        val cfClientId = getSecret(KEY_MAGPIE_CF_ID)?.trim().orEmpty()
        val cfClientSecret = getSecret(KEY_MAGPIE_CF_SECRET)?.trim().orEmpty()
        val rawCredOrigin = getSecret(KEY_MAGPIE_CREDENTIAL_ORIGIN)
        val hasStoredCreds = apiKey.isNotEmpty() || cfClientId.isNotEmpty() || cfClientSecret.isNotEmpty()
        val credOrigin = when {
            rawCredOrigin != null -> HttpOriginGuard.extractNormalizedOrigin(rawCredOrigin)
            hasStoredCreds -> {
                val primaryBase = getSecret(KEY_API_BASE_URL)?.trim().orEmpty()
                HttpOriginGuard.extractNormalizedOrigin(resolveEffectiveMagpieUrl(reusePrimary, baseUrl, primaryBase))
            }
            else -> ""
        }
        return MagpiePluginConfig(
            enabled = getSecret(KEY_MAGPIE_ENABLED) == "true",
            reusePrimaryEndpoint = reusePrimary,
            baseUrl = baseUrl,
            apiKey = apiKey,
            cfClientId = cfClientId,
            cfClientSecret = cfClientSecret,
            pinnedAccount = getSecret(KEY_MAGPIE_PINNED_ACCOUNT)?.trim().orEmpty(),
            enabledMcpServers = getSecret(KEY_MAGPIE_MCP_SERVERS).orEmpty().split(',').map { it.trim() }.filter { it.isNotEmpty() }.distinct(),
            credentialOrigin = credOrigin,
        )
    }

    private fun resolveEffectiveMagpieUrl(reusePrimary: Boolean, customBaseUrl: String, primaryBaseUrl: String): String =
        if (reusePrimary) primaryBaseUrl.trim() else customBaseUrl.trim()

    fun saveMagpiePluginConfig(
        enabled: Boolean? = null,
        reusePrimaryEndpoint: Boolean? = null,
        baseUrl: String? = null,
        apiKey: String? = null,
        clearApiKey: Boolean = false,
        cfClientId: String? = null,
        cfClientSecret: String? = null,
        clearCfSecret: Boolean = false,
        pinnedAccount: String? = null,
        enabledMcpServers: List<String>? = null,
    ): MagpiePluginConfig = synchronized(configLock) {
        val prevCfg = readMagpiePluginConfigUnlocked()
        val primaryBaseUrl = getSecret(KEY_API_BASE_URL)?.trim().orEmpty()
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

        val effKey = unmaskedSecret(apiKey)
        val effCf = unmaskedSecret(cfClientSecret)

        // Wipe credentials BEFORE persisting the new URL whenever the effective origin changes.
        if (clearStaleCreds) {
            removeSecret(KEY_MAGPIE_API_KEY)
            removeSecret(KEY_MAGPIE_CF_SECRET)
            removeSecret(KEY_MAGPIE_CF_ID)
            removeSecret(KEY_MAGPIE_CREDENTIAL_ORIGIN)
        }

        enabled?.let { putSecret(KEY_MAGPIE_ENABLED, if (it) "true" else "false") }
        reusePrimaryEndpoint?.let { putSecret(KEY_MAGPIE_REUSE_PRIMARY, if (it) "true" else "false") }
        baseUrl?.let { putSecret(KEY_MAGPIE_BASE_URL, it.trim()) }

        if (clearStaleCreds) {
            if (!clearApiKey && !effKey.isNullOrBlank()) putSecret(KEY_MAGPIE_API_KEY, effKey.trim())
            if (!cfClientId.isNullOrBlank()) putSecret(KEY_MAGPIE_CF_ID, cfClientId.trim())
            if (!clearCfSecret && !effCf.isNullOrBlank()) putSecret(KEY_MAGPIE_CF_SECRET, effCf.trim())
        } else {
            updateSecretField(KEY_MAGPIE_API_KEY, effKey, clearApiKey)
            cfClientId?.let { putSecret(KEY_MAGPIE_CF_ID, it.trim()) }
            updateSecretField(KEY_MAGPIE_CF_SECRET, effCf, clearCfSecret)
        }

        val hasStoredCreds = !getSecret(KEY_MAGPIE_API_KEY).isNullOrBlank() ||
            !getSecret(KEY_MAGPIE_CF_ID).isNullOrBlank() ||
            !getSecret(KEY_MAGPIE_CF_SECRET).isNullOrBlank()
        if (hasStoredCreds && nextOrigin.isNotEmpty()) {
            putSecret(KEY_MAGPIE_CREDENTIAL_ORIGIN, nextOrigin)
        } else {
            removeSecret(KEY_MAGPIE_CREDENTIAL_ORIGIN)
        }

        pinnedAccount?.let { putSecret(KEY_MAGPIE_PINNED_ACCOUNT, it.trim().take(120)) }
        enabledMcpServers?.let { list ->
            val safe = list.map { it.trim() }.filter { it.matches(Regex("^[A-Za-z0-9_-]{1,48}$")) }.distinct()
            putSecret(KEY_MAGPIE_MCP_SERVERS, safe.joinToString(","))
        }
        readMagpiePluginConfigUnlocked()
    }

    fun saveGatewayConfig(
        apiBaseUrl: String? = null, apiKey: String? = null, wireProtocol: String? = null,
        defaultModel: String? = null, startInstruction: String? = null, clearApiKey: Boolean = false,
        modelProfiles: List<ModelProfilePatch>? = null, activeModelProfileId: String? = null,
    ): StandaloneGatewayConfig = synchronized(configLock) {
        putSecret(KEY_LEGACY_DEFAULT_CLEANED, "true")
        val prevPrimaryBase = getSecret(KEY_API_BASE_URL)?.trim().orEmpty()
        fun handleOriginChange(nextBase: String): Boolean {
            val changed = prevPrimaryBase.isNotEmpty() && !HttpOriginGuard.isSameOrigin(prevPrimaryBase, nextBase)
            val m = if (changed) readMagpiePluginConfigUnlocked() else null
            if (m != null && GatewayModelProfiles.shouldClearBoundMagpieCredentials(prevPrimaryBase, nextBase, m.reusePrimaryEndpoint, m.baseUrl, m.credentialOrigin)) {
                removeSecret(KEY_MAGPIE_API_KEY); removeSecret(KEY_MAGPIE_CF_ID); removeSecret(KEY_MAGPIE_CF_SECRET); removeSecret(KEY_MAGPIE_CREDENTIAL_ORIGIN)
            }
            return changed
        }
        if (modelProfiles != null || activeModelProfileId != null) {
            GatewayModelProfiles.applyProfileGatewaySave(
                getGatewayConfig(), modelProfiles, activeModelProfileId, wireProtocol, startInstruction,
                DEFAULT_WIRE_PROTOCOL, DEFAULT_MODEL_ID, ::putSecret, ::removeSecret, ::handleOriginChange,
                KEY_MODEL_PROFILES, KEY_ACTIVE_MODEL_PROFILE_ID, KEY_API_BASE_URL, KEY_API_KEY,
                KEY_WIRE_PROTOCOL, KEY_DEFAULT_MODEL, KEY_START_INSTRUCTION,
            )
            return@synchronized getGatewayConfig()
        }
        val originChanged = if (apiBaseUrl != null) handleOriginChange(apiBaseUrl.trim()) else false
        val effKey = unmaskedSecret(apiKey)
        apiBaseUrl?.let { putSecret(KEY_API_BASE_URL, it.trim()) }
        updateSecretField(KEY_API_KEY, effKey, clearApiKey || (originChanged && effKey.isNullOrBlank()))
        if (wireProtocol != null) putSecret(KEY_WIRE_PROTOCOL, wireProtocol.trim().ifEmpty { DEFAULT_WIRE_PROTOCOL })
        else if (originChanged) putSecret(KEY_WIRE_PROTOCOL, DEFAULT_WIRE_PROTOCOL)
        defaultModel?.let { putSecret(KEY_DEFAULT_MODEL, it.trim().ifEmpty { DEFAULT_MODEL_ID }) }
        startInstruction?.let { putSecret(KEY_START_INSTRUCTION, it.take(4_000)) }
        if (apiBaseUrl != null || apiKey != null || defaultModel != null || clearApiKey) {
            val (synced, activeId) = GatewayModelProfiles.syncLegacyEndpointIntoProfiles(
                GatewayModelProfiles.decodeStoredProfiles(getSecret(KEY_MODEL_PROFILES)), getSecret(KEY_ACTIVE_MODEL_PROFILE_ID).orEmpty(),
                getSecret(KEY_API_BASE_URL).orEmpty(), getSecret(KEY_API_KEY).orEmpty(), getSecret(KEY_DEFAULT_MODEL).orEmpty(),
            )
            putSecret(KEY_MODEL_PROFILES, GatewayModelProfiles.encodeStoredProfiles(synced)); putSecret(KEY_ACTIVE_MODEL_PROFILE_ID, activeId)
        }
        getGatewayConfig()
    }

    private fun fileStamp(f: File): Long = if (f.isFile) (f.lastModified() shl 20) xor f.length() else -1L

    fun readMemoryMd(): String = synchronized(memoryFileLock) {
        val f = File(storageDir, FILE_MEMORY_MD); val stamp = fileStamp(f)
        cachedMemoryMd?.takeIf { stamp == cachedMemoryStamp }?.let { return@synchronized it }
        val loaded = if (f.isFile) f.readText(StandardCharsets.UTF_8).take(MAX_MEMORY_CHARS) else ""
        cachedMemoryMd = loaded; cachedMemoryStamp = stamp; loaded
    }

    fun writeMemoryMd(content: String): Result<String> = synchronized(memoryFileLock) {
        if (content.length > MAX_MEMORY_CHARS) return@synchronized Result.failure(IllegalArgumentException("MEMORY.md length (${content.length}) exceeds cap ($MAX_MEMORY_CHARS chars)."))
        storageDir.mkdirs(); val f = File(storageDir, FILE_MEMORY_MD)
        f.writeText(content, StandardCharsets.UTF_8)
        cachedMemoryMd = content; cachedMemoryStamp = fileStamp(f); Result.success(content)
    }

    fun readUserMd(): String = synchronized(memoryFileLock) {
        val f = File(storageDir, FILE_USER_MD); val stamp = fileStamp(f)
        cachedUserMd?.takeIf { stamp == cachedUserStamp }?.let { return@synchronized it }
        val loaded = if (f.isFile) f.readText(StandardCharsets.UTF_8).take(MAX_USER_CHARS) else ""
        cachedUserMd = loaded; cachedUserStamp = stamp; loaded
    }

    fun writeUserMd(content: String): Result<String> = synchronized(memoryFileLock) {
        if (content.length > MAX_USER_CHARS) return@synchronized Result.failure(IllegalArgumentException("USER.md length (${content.length}) exceeds cap ($MAX_USER_CHARS chars)."))
        storageDir.mkdirs(); val f = File(storageDir, FILE_USER_MD)
        f.writeText(content, StandardCharsets.UTF_8)
        cachedUserMd = content; cachedUserStamp = fileStamp(f); Result.success(content)
    }

    fun manageMemory(target: String, operation: String, content: String = "", oldText: String = ""): JsonObject = synchronized(memoryFileLock) {
        val isUser = target.trim().equals("user", ignoreCase = true)
        SessionStoreSupport.applyMemoryOperation(
            targetLabel = if (isUser) "user" else "memory", operation = operation,
            current = if (isUser) readUserMd() else readMemoryMd(), cap = if (isUser) MAX_USER_CHARS else MAX_MEMORY_CHARS,
            content = content, oldText = oldText, writer = { next -> if (isUser) writeUserMd(next) else writeMemoryMd(next) },
        )
    }

    fun listSessions(): List<StoredSessionRecord> = sessionsSnapshot ?: ensureSessionsLoaded()

    fun getSession(sessionId: String): StoredSessionRecord? = listSessions().firstOrNull { it.id == sessionId }

    internal fun searchSessions(query: String, limit: Int = 20, offset: Int = 0): List<SessionStoreSupport.SessionSearchHit> =
        SessionStoreSupport.searchSessions(listSessions(), query, limit, offset)

    fun upsertSession(session: StoredSessionRecord): StoredSessionRecord = synchronized(sessionIoLock) {
        val previous = ensureSessionsLoaded()
        val existing = previous.toMutableList()
        val idx = existing.indexOfFirst { it.id == session.id }
        if (idx >= 0) {
            val current = existing[idx]
            if (session.updatedAt < current.updatedAt) {
                return@synchronized current
            }
            existing[idx] = session
        } else {
            existing.add(0, session)
        }
        val next = SessionStoreSupport.retainSessions(existing)
        commitSessionUpdate(session, previous, next)
        session
    }

    fun createSessionIfAbsent(session: StoredSessionRecord): StoredSessionRecord? = synchronized(sessionIoLock) {
        val previous = ensureSessionsLoaded()
        if (previous.any { it.id == session.id }) return@synchronized null
        val existing = previous.toMutableList()
        existing.add(0, session)
        val next = SessionStoreSupport.retainSessions(existing)
        commitSessionUpdate(session, previous, next)
        session
    }

    fun appendSessionTurn(sessionId: String, modelId: String, userText: String, assistantText: String): StoredSessionRecord {
        val now = System.currentTimeMillis()
        return appendStructuredMessages(
            sessionId = sessionId, modelId = modelId,
            newMessages = listOf(
                StoredSessionMessage(role = "user", content = userText, timestampMs = now),
                StoredSessionMessage(role = "assistant", content = assistantText, timestampMs = now + 1),
            ),
            titleHint = userText,
        )
    }

    internal fun appendStructuredMessages(
        sessionId: String,
        modelId: String,
        newMessages: List<StoredSessionMessage>,
        todos: List<StoredTodoItem>? = null,
        titleHint: String? = null,
        activeAccount: PcSessionContextSupport.AgentHubAccountScope? = null,
    ): StoredSessionRecord = synchronized(sessionIoLock) {
        val previous = ensureSessionsLoaded()
        val (updated, all) = SessionStoreSupport.appendStructuredMessagesToList(previous, sessionId, modelId, newMessages, todos, titleHint, activeAccount)
        commitSessionUpdate(updated, previous, all)
        updated
    }

    fun patchSessionMetadata(
        sessionId: String,
        title: String? = null,
        pinned: Boolean? = null,
        archived: Boolean? = null,
        modelId: String? = null,
        harnessMode: String? = null,
        executionPlane: String? = null,
        strengthProfile: String? = null,
        todos: List<StoredTodoItem>? = null,
        effort: String? = null,
    ): StoredSessionRecord {
        val defaultModel = getGatewayConfig().defaultModel
        return synchronized(sessionIoLock) {
            val previous = ensureSessionsLoaded()
            val (updated, all) = SessionStoreSupport.patchMetadataInList(
                previous, sessionId, defaultModel,
                title, pinned, archived, modelId, harnessMode, executionPlane, strengthProfile, todos, effort,
            )
            commitSessionUpdate(updated, previous, all)
            updated
        }
    }

    fun truncateSession(
        sessionId: String,
        keepCount: Int? = null,
        beforeEntryId: String? = null,
        afterEntryId: String? = null,
    ): StoredSessionRecord? = synchronized(sessionIoLock) {
        val previous = ensureSessionsLoaded()
        val existing = previous.toMutableList()
        val idx = existing.indexOfFirst { it.id == sessionId }
        if (idx < 0) return@synchronized null
        val current = existing[idx]
        val sliced = SessionStoreSupport.resolveTruncatedMessages(current, keepCount, beforeEntryId, afterEntryId) ?: return@synchronized null
        val updated = current.copy(messages = sliced, updatedAt = maxOf(System.currentTimeMillis(), current.updatedAt))
        existing[idx] = updated
        val next = SessionStoreSupport.retainSessions(existing)
        commitSessionUpdate(updated, previous, next)
        updated
    }

    fun branchSession(
        sourceSessionId: String,
        entryId: String,
        newSessionId: String? = null,
        newTitle: String? = null,
    ): StoredSessionRecord? = synchronized(sessionIoLock) {
        val previous = ensureSessionsLoaded()
        val (branched, all) = SessionStoreSupport.branchSessionInList(previous, sourceSessionId, entryId, newSessionId, newTitle)
            ?: return@synchronized null
        commitSessionUpdate(branched, previous, all)
        branched
    }

    fun exportSessionMarkdown(sessionId: String): Pair<String, String>? =
        getSession(sessionId)?.let(SessionStoreSupport::exportSessionMarkdown)

    fun deleteSession(sessionId: String): Boolean = synchronized(sessionIoLock) {
        val previous = ensureSessionsLoaded()
        val filtered = previous.filterNot { it.id == sessionId }
        if (filtered.size == previous.size) return@synchronized false
        sessionDiskStore.deleteSession(sessionId)
        synchronized(sessionStateLock) {
            sessionsSnapshot = filtered
        }
        true
    }

    private fun ensureSessionsLoaded(): List<StoredSessionRecord> {
        sessionsSnapshot?.let { return it }
        return synchronized(sessionIoLock) {
            sessionsSnapshot ?: synchronized(sessionStateLock) {
                sessionsSnapshot ?: sessionDiskStore.loadAll().also { sessionsSnapshot = it }
            }
        }
    }

    private fun commitSessionUpdate(
        updated: StoredSessionRecord,
        previous: List<StoredSessionRecord>,
        next: List<StoredSessionRecord>,
    ) {
        val nextIds = next.mapTo(HashSet(next.size * 2)) { it.id }
        if (updated.id in nextIds) {
            sessionDiskStore.writeSession(updated)
        }
        for (old in previous) {
            if (old.id !in nextIds) {
                sessionDiskStore.deleteSession(old.id)
            }
        }
        synchronized(sessionStateLock) {
            sessionsSnapshot = next
        }
    }

    companion object {
        const val PREFS_NAME = "dev.tanner.osmat.secure_prefs"
        const val MASTER_KEY_ALIAS = "osmat.aes256.config.v1"
        const val LEGACY_PACKAGE = NotificationOwnerHandoff.LEGACY_PACKAGE
        const val OSMAT_PACKAGE = NotificationOwnerHandoff.OSMAT_PACKAGE
        const val MAX_MEMORY_CHARS = 2200
        const val MAX_USER_CHARS = 1375
        const val DEFAULT_API_BASE_URL = ""
        const val DEFAULT_WIRE_PROTOCOL = "chat_completions"
        const val DEFAULT_MODEL_ID = ""

        private const val FILE_MEMORY_MD = "MEMORY.md"
        private const val FILE_USER_MD = "USER.md"
        private const val KEY_HANDOFF_COMPLETED = "notification_handoff_completed"
        private const val KEY_LEGACY_DEFAULT_CLEANED = "legacy_default_cleaned_v23"
        private const val KEY_API_BASE_URL = "gateway_api_base_url"
        private const val KEY_API_KEY = "gateway_api_key"
        private const val KEY_WIRE_PROTOCOL = "gateway_wire_protocol"
        private const val KEY_DEFAULT_MODEL = "gateway_default_model"
        private const val KEY_START_INSTRUCTION = "gateway_start_instruction"
        private const val KEY_MODEL_PROFILES = "gateway_model_profiles_v1"
        private const val KEY_ACTIVE_MODEL_PROFILE_ID = "gateway_active_model_profile_id"
        private const val KEY_AGENTHUB_BASE_URL = "agenthub_base_url"
        private const val KEY_AGENTHUB_TOKEN = "agenthub_token"
        private const val KEY_AGENTHUB_COOKIE = "agenthub_cookie"
        private const val KEY_AGENTHUB_CF_ID = "agenthub_cf_id"
        private const val KEY_AGENTHUB_CF_SECRET = "agenthub_cf_secret"
        private const val KEY_MAGPIE_ENABLED = "magpie_plugin_enabled"
        private const val KEY_MAGPIE_REUSE_PRIMARY = "magpie_plugin_reuse_primary"
        private const val KEY_MAGPIE_BASE_URL = "magpie_plugin_base_url"
        private const val KEY_MAGPIE_API_KEY = "magpie_plugin_api_key"
        private const val KEY_MAGPIE_CF_ID = "magpie_plugin_cf_id"
        private const val KEY_MAGPIE_CF_SECRET = "magpie_plugin_cf_secret"
        private const val KEY_MAGPIE_PINNED_ACCOUNT = "magpie_plugin_pinned_account"
        private const val KEY_MAGPIE_MCP_SERVERS = "magpie_plugin_mcp_servers"
        private const val KEY_MAGPIE_CREDENTIAL_ORIGIN = "magpie_plugin_credential_origin"

        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_IV_BYTES = 12
        private const val GCM_TAG_BITS = 128
        private val secureRandom = SecureRandom()

        private fun maskApiKey(key: String): String {
            val t = key.trim()
            return when { t.isEmpty() -> ""; t.length <= 8 -> "••••"; else -> "${t.take(4)}••••${t.takeLast(4)}" }
        }

        @JvmStatic
        fun computeAgentHubAuthFingerprint(token: String, cookie: String): String {
            val cleanToken = token.replace("\r", "").replace("\n", "").trim()
            val cleanCookie = cookie.replace("\r", "").replace("\n", "").trim()
            if (cleanToken.isEmpty() && cleanCookie.isEmpty()) return ""
            val digest = MessageDigest.getInstance("SHA-256")
                .digest("$cleanToken\u0000$cleanCookie".toByteArray(StandardCharsets.UTF_8))
            return digest.take(8).joinToString("") { "%02x".format(it) }
        }

        @JvmStatic
        fun shouldSuppressDuplicatePush(hermesInstalled: Boolean, handoffCompleted: Boolean): Boolean =
            NotificationOwnerHandoff.shouldSuppressDuplicatePush(hermesInstalled, handoffCompleted)

        @JvmStatic
        fun generateJvmTestKey(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

        @JvmStatic
        fun encryptValue(plaintext: String, key: SecretKey, aad: String = OSMAT_PACKAGE): String {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            fun initFallbackIv(): ByteArray = ByteArray(GCM_IV_BYTES).also {
                secureRandom.nextBytes(it)
                cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, it))
            }
            val iv = try {
                cipher.init(Cipher.ENCRYPT_MODE, key)
                cipher.iv?.takeIf { it.isNotEmpty() } ?: initFallbackIv()
            } catch (_: InvalidAlgorithmParameterException) {
                initFallbackIv()
            } catch (_: UnsupportedOperationException) {
                initFallbackIv()
            }
            cipher.updateAAD(aad.toByteArray(StandardCharsets.UTF_8))
            val ciphertext = cipher.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8))
            val enc = Base64.getUrlEncoder().withoutPadding()
            return "v1:${enc.encodeToString(iv)}:${enc.encodeToString(ciphertext)}"
        }

        @JvmStatic
        fun decryptValue(envelope: String, key: SecretKey, aad: String = OSMAT_PACKAGE): String {
            val parts = envelope.split(':')
            require(parts.size == 3 && parts[0] == "v1") { "Malformed AES-GCM envelope" }
            val dec = Base64.getUrlDecoder()
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, dec.decode(parts[1])))
            cipher.updateAAD(aad.toByteArray(StandardCharsets.UTF_8))
            return String(cipher.doFinal(dec.decode(parts[2])), StandardCharsets.UTF_8)
        }

        private val singletonLock = Any()
        @Volatile private var sharedInstance: SecureConfigStore? = null

        @JvmStatic
        fun getInstance(context: Context): SecureConfigStore =
            sharedInstance ?: synchronized(singletonLock) {
                sharedInstance ?: SecureConfigStore(context.applicationContext).also { sharedInstance = it }
            }

        private val masterKeyLock = Any()
        @Volatile private var cachedAndroidMasterKey: SecretKey? = null

        private fun getOrCreateAndroidMasterKey(): SecretKey =
            cachedAndroidMasterKey ?: synchronized(masterKeyLock) {
                cachedAndroidMasterKey ?: run {
                    val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
                    val existing = (ks.getEntry(MASTER_KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.secretKey
                    val key = existing ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE).apply {
                        init(
                            KeyGenParameterSpec.Builder(MASTER_KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                                .setKeySize(256)
                                .build(),
                        )
                    }.generateKey()
                    cachedAndroidMasterKey = key
                    key
                }
            }
    }
}
