package dev.tanner.osmat.security

import android.content.Context
import android.content.SharedPreferences
import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.keepalive.WireGenerationParams
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileDescriptor
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import javax.crypto.SecretKey

/**
 * AES-256-GCM authenticated configuration store + bounded structured local file store (`sessions/`,
 * `MEMORY.md <= 2200 chars`, `USER.md <= 1375 chars`) for Osmat Android Edge.
 *
 * Author: Tanner
 */
class SecureConfigStore private constructor(
    private val keyProvider: () -> SecretKey,
    private val reader: (String) -> String?,
    private val batchWriter: (Map<String, String?>) -> Unit,
    val storageDir: File,
    private val keyResetter: (() -> SecretKey)? = null,
    private val clearStore: () -> Unit = {},
    sessionDiskStoreFactory: (File, Json) -> SessionDiskStore = { dir, j -> SessionDiskStore(dir, j) },
    private val syncFd: (FileDescriptor) -> Unit = { it.sync() },
) {
    private constructor(appContext: Context, prefs: SharedPreferences) : this(
        keyProvider = AndroidMasterKeySupport::getOrCreateMasterKey,
        reader = { k -> prefs.getString(k, null) },
        batchWriter = { entries -> AndroidMasterKeySupport.commitPreferencesBatch(prefs, entries) },
        storageDir = File(appContext.filesDir, "osmat-store"),
        keyResetter = AndroidMasterKeySupport::resetAndRegenerateMasterKey,
        clearStore = { AndroidMasterKeySupport.clearPreferences(prefs) },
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
        batchWriter = { entries -> applyMapBatch(backingMap, entries) },
        storageDir = storageDir,
    )

    internal constructor(
        secretKey: SecretKey,
        backingMap: MutableMap<String, String>,
        storageDir: File,
        syncFd: (FileDescriptor) -> Unit = { it.sync() },
        sessionDiskStoreFactory: (File, Json) -> SessionDiskStore,
    ) : this(
        keyProvider = { secretKey },
        reader = { k -> backingMap[k] },
        batchWriter = { entries -> applyMapBatch(backingMap, entries) },
        storageDir = storageDir,
        sessionDiskStoreFactory = sessionDiskStoreFactory,
        syncFd = syncFd,
    )

    internal constructor(
        keyProvider: () -> SecretKey,
        keyResetter: (() -> SecretKey)?,
        backingMap: MutableMap<String, String> = LinkedHashMap(),
        storageDir: File = Files.createTempDirectory("osmat-jvm-store").toFile(),
        batchWriter: ((Map<String, String?>) -> Unit)? = null,
    ) : this(
        keyProvider = keyProvider,
        reader = { k -> backingMap[k] },
        batchWriter = batchWriter ?: { entries -> applyMapBatch(backingMap, entries) },
        storageDir = storageDir,
        keyResetter = keyResetter,
        clearStore = { backingMap.clear() },
    )

    data class StandaloneGatewayConfig(
        val apiBaseUrl: String = DEFAULT_API_BASE_URL,
        val apiKey: String = "",
        val apiKeyPool: List<String> = emptyList(),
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
            put("apiBaseUrl", HttpOriginGuard.stripEmbeddedUrlCredentials(apiBaseUrl)); put("hasApiKey", apiKey.isNotBlank()); put("apiKeyMasked", maskApiKey(apiKey))
            put("wireProtocol", wireProtocol); put("defaultModel", defaultModel); put("startInstruction", startInstruction)
            put("agentHubBaseUrl", HttpOriginGuard.stripEmbeddedUrlCredentials(agentHubBaseUrl)); put("hasAgentHubAuth", hasAgentHubAuth); put("agentHubTokenMasked", agentHubTokenMasked)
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
            put("agentHubBaseUrl", HttpOriginGuard.stripEmbeddedUrlCredentials(baseUrl))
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
        val boundOrigin: String = "",
    ) {
        fun toPublicJson(
            effectiveBaseUrl: String,
            effectiveApiKey: String,
            effectiveCfClientId: String = cfClientId,
            effectiveHasCfSecret: Boolean = cfClientSecret.isNotBlank(),
            effectivePinnedAccount: String = pinnedAccount,
        ): JsonObject = buildJsonObject {
            put("enabled", enabled); put("reusePrimaryEndpoint", reusePrimaryEndpoint)
            put("baseUrl", HttpOriginGuard.stripEmbeddedUrlCredentials(baseUrl))
            put("effectiveBaseUrl", HttpOriginGuard.stripEmbeddedUrlCredentials(effectiveBaseUrl))
            put("hasApiKey", effectiveApiKey.isNotBlank())
            put("apiKeyMasked", maskApiKey(effectiveApiKey)); put("cfClientId", effectiveCfClientId)
            put("hasCfSecret", effectiveHasCfSecret); put("pinnedAccount", effectivePinnedAccount)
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
    data class StoredThinkingBlock(
        val thinking: String = "",
        val signature: String = "",
        val redactedData: String = "",
        val thoughtSignature: String = "",
        val reasoningDetail: JsonObject? = null,
        val reasoningDetailOrigin: String = "",
    )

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
        val dreamEligible: Boolean = true,
        val keepRecentTurns: Int = 2,
        val foldOnly: Boolean = false,
        val foldAllKeptToolResults: Boolean = false,
        val retainedTokens: Int = 0,
        val checkpointContext: StoredContext? = null,
        val modelId: String = "",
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
        val groupId: String = "",
        val harnessMode: String = "auto",
        val executionPlane: String = "phone-direct-api",
        val strengthProfile: String = "",
        val todos: List<StoredTodoItem> = emptyList(),
        val effort: String = "",
        val allowedTools: List<String> = emptyList(),
        val generationParams: WireGenerationParams? = null,
        val parentSessionId: String = "",
        val branchedFromEntryId: String = "",
    ) {
        internal fun toJson(
            includeEntries: Boolean = true,
            activeAccount: PcSessionContextSupport.AgentHubAccountScope? = null,
        ): JsonObject = SessionStoreSupport.sessionRecordToJson(this, includeEntries, activeAccount)
    }

    private val memoryFileLock = Any()
    private val sessionStateLock = Any()
    private val sessionIoLock = Any()
    private val sessionEpochs = SessionEpochTracker()
    private val configLock = Any()
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val sessionDiskStore = sessionDiskStoreFactory(storageDir, json)
    private val secrets = AndroidMasterKeySupport.SecretStorage(
        keyProvider = keyProvider,
        keyResetter = keyResetter,
        reader = reader,
        batchWriter = batchWriter,
        clearStore = clearStore,
        encrypt = { k, plain, key -> encryptValue(plain, key, aad = "$OSMAT_PACKAGE:$k") },
        decrypt = { k, raw, key -> decryptValue(raw, key, aad = "$OSMAT_PACKAGE:$k") },
    )
    private var cachedMemoryMd: String? = null
    private var cachedMemoryStamp: Long = Long.MIN_VALUE
    private var cachedUserMd: String? = null
    private var cachedUserStamp: Long = Long.MIN_VALUE
    @Volatile private var sessionsSnapshot: List<StoredSessionRecord>? = null

    init {
        runCatching { storageDir.mkdirs() }
    }

    fun putSecret(key: String, plaintext: String) = secrets.put(key, plaintext)

    fun getSecret(key: String): String? = secrets.get(key)

    fun removeSecret(key: String) = secrets.remove(key)

    fun <T> withConfigLock(block: () -> T): T = synchronized(configLock, block)

    fun requireSecretsReadable(vararg keys: String) = secrets.requireReadable(*keys)

    fun isHandoffCompleted(): Boolean = getSecret(KEY_HANDOFF_COMPLETED) == "true"

    fun setHandoffCompleted(completed: Boolean) = putSecret(KEY_HANDOFF_COMPLETED, if (completed) "true" else "false")

    private fun unmaskedSecret(raw: String?): String? = raw?.takeUnless { LoopbackHttpSupport.isMaskedSecretPlaceholder(it) }

    fun getGatewayConfig(): StandaloneGatewayConfig = synchronized(configLock) {
        if (getSecret(KEY_LEGACY_DEFAULT_CLEANED) != "true") {
            val readableForLegacyCleanup = runCatching {
                secrets.requireReadable(KEY_LEGACY_DEFAULT_CLEANED, KEY_API_BASE_URL, KEY_API_KEY, KEY_DEFAULT_MODEL)
            }.isSuccess
            if (readableForLegacyCleanup) {
                val legacyUrl = getSecret(KEY_API_BASE_URL)?.trim().orEmpty()
                val legacyKey = getSecret(KEY_API_KEY).orEmpty()
                val legacyModel = getSecret(KEY_DEFAULT_MODEL)?.trim().orEmpty()
                val isLegacyResidue = legacyKey.isBlank() && legacyUrl == "http://127.0.0.1:3425" &&
                    (legacyModel.isEmpty() || legacyModel == "anthropic/claude-sonnet-4-5")
                try {
                    secrets.commitBatch { batch ->
                        if (isLegacyResidue) {
                            batch.remove(KEY_API_BASE_URL)
                            batch.remove(KEY_DEFAULT_MODEL)
                        }
                        batch.put(KEY_LEGACY_DEFAULT_CLEANED, "true")
                    }
                } catch (error: Exception) {
                    if (AndroidMasterKeySupport.isRecoverableKeystoreException(error)) throw error
                }
            }
        }
        readGatewayConfigUnlocked(::getSecret)
    }

    private fun readGatewayConfigUnlocked(getSecret: (String) -> String?): StandaloneGatewayConfig {
        val rawUrl = getSecret(KEY_API_BASE_URL)?.trim().orEmpty()
        val rawKey = getSecret(KEY_API_KEY).orEmpty()
        val rawModel = getSecret(KEY_DEFAULT_MODEL)?.trim().orEmpty()
        val hub = AgentHubConfigSupport.read(getSecret)
        val unified = GatewayModelProfiles.normalizeUnifiedGatewayEndpoint(
            GatewayModelProfiles.decodeStoredProfiles(getSecret(KEY_MODEL_PROFILES)),
            getSecret(KEY_ACTIVE_MODEL_PROFILE_ID), rawUrl, rawKey, rawModel,
        )
        return StandaloneGatewayConfig(
            apiBaseUrl = unified.apiBaseUrl.ifEmpty { DEFAULT_API_BASE_URL },
            apiKey = unified.apiKey,
            apiKeyPool = unified.apiKeyPool,
            wireProtocol = getSecret(KEY_WIRE_PROTOCOL)?.trim()?.ifEmpty { DEFAULT_WIRE_PROTOCOL } ?: DEFAULT_WIRE_PROTOCOL,
            defaultModel = unified.defaultModel.ifEmpty { DEFAULT_MODEL_ID },
            startInstruction = getSecret(KEY_START_INSTRUCTION).orEmpty(),
            agentHubBaseUrl = hub.baseUrl,
            hasAgentHubAuth = hub.token.isNotBlank() || hub.cookie.isNotBlank(),
            agentHubTokenMasked = maskApiKey(hub.token.ifBlank { hub.cookie }),
            agentHubAuthFingerprint = computeAgentHubAuthFingerprint(hub.token, hub.cookie),
            modelProfiles = unified.profiles,
            activeModelProfileId = unified.activeId,
        )
    }

    fun resolveProfileApiKeyForProbe(profileId: String?, effectiveBase: String): String? =
        GatewayModelProfiles.resolveProfileApiKeyForProbe(getGatewayConfig().modelProfiles, profileId, effectiveBase)

    fun getAgentHubConfig(): AgentHubGatewayConfig = synchronized(configLock) {
        AgentHubConfigSupport.read(::getSecret)
    }

    fun saveAgentHubConfig(
        baseUrl: String? = null,
        token: String? = null,
        cookie: String? = null,
        cfClientId: String? = null,
        cfClientSecret: String? = null,
        clearAuth: Boolean = false,
        clearCfSecret: Boolean = false,
    ): AgentHubGatewayConfig = synchronized(configLock) {
        secrets.requireReadable(*AgentHubConfigSupport.ALL_KEYS)
        secrets.commitBatch { batch ->
            AgentHubConfigSupport.save(
                batch::get, batch::put, batch::remove,
                baseUrl, token, cookie, cfClientId, cfClientSecret, clearAuth, clearCfSecret,
            )
        }
    }

    private val magpieKeys = MagpiePluginConfigSupport.SecretKeys(
        primaryBaseUrl = KEY_API_BASE_URL,
        enabled = KEY_MAGPIE_ENABLED,
        reusePrimary = KEY_MAGPIE_REUSE_PRIMARY,
        baseUrl = KEY_MAGPIE_BASE_URL,
        apiKey = KEY_MAGPIE_API_KEY,
        cfId = KEY_MAGPIE_CF_ID,
        cfSecret = KEY_MAGPIE_CF_SECRET,
        pinnedAccount = KEY_MAGPIE_PINNED_ACCOUNT,
        mcpServers = KEY_MAGPIE_MCP_SERVERS,
        credentialOrigin = KEY_MAGPIE_CREDENTIAL_ORIGIN,
        boundOrigin = KEY_MAGPIE_BOUND_ORIGIN,
    )

    fun getMagpiePluginConfig(): MagpiePluginConfig = synchronized(configLock) {
        readMagpiePluginConfigUnlocked()
    }

    private fun readMagpiePluginConfigUnlocked(): MagpiePluginConfig =
        MagpiePluginConfigSupport.readConfig(::getSecret, magpieKeys)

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
        pinnedAccountExplicit: Boolean = false,
    ): MagpiePluginConfig = synchronized(configLock) {
        secrets.requireReadable(*magpieKeys.allKeys())
        secrets.commitBatch { batch ->
            MagpiePluginConfigSupport.saveConfig(
                batch::get, batch::put, batch::remove, ::unmaskedSecret, magpieKeys,
                enabled, reusePrimaryEndpoint, baseUrl, apiKey, clearApiKey,
                cfClientId, cfClientSecret, clearCfSecret, pinnedAccount, enabledMcpServers, pinnedAccountExplicit,
            )
        }
    }

    fun saveGatewayConfig(
        apiBaseUrl: String? = null, apiKey: String? = null, wireProtocol: String? = null,
        defaultModel: String? = null, startInstruction: String? = null, clearApiKey: Boolean = false,
        modelProfiles: List<ModelProfilePatch>? = null, activeModelProfileId: String? = null,
    ): StandaloneGatewayConfig = synchronized(configLock) {
        secrets.requireReadable(
            KEY_MODEL_PROFILES, KEY_ACTIVE_MODEL_PROFILE_ID, KEY_API_BASE_URL, KEY_API_KEY, KEY_DEFAULT_MODEL,
            *magpieKeys.allKeys(),
        )
        secrets.commitBatch { batch ->
            val current = readGatewayConfigUnlocked(batch::get)
            batch.put(KEY_LEGACY_DEFAULT_CLEANED, "true")
            val prevPrimaryBase = current.apiBaseUrl
            fun handleOriginChange(nextBase: String): Boolean = MagpiePluginConfigSupport.handlePrimaryOriginChange(
                batch::get, batch::put, batch::remove, magpieKeys, prevPrimaryBase, nextBase,
            )
            if (modelProfiles != null || activeModelProfileId != null) {
                GatewayModelProfiles.applyProfileGatewaySave(
                    current, modelProfiles, activeModelProfileId, wireProtocol, startInstruction,
                    DEFAULT_WIRE_PROTOCOL, DEFAULT_MODEL_ID, batch::put, batch::remove, ::handleOriginChange,
                    KEY_MODEL_PROFILES, KEY_ACTIVE_MODEL_PROFILE_ID, KEY_API_BASE_URL, KEY_API_KEY,
                    KEY_WIRE_PROTOCOL, KEY_DEFAULT_MODEL, KEY_START_INSTRUCTION,
                )
            } else {
                GatewayModelProfiles.applyLegacyGatewaySave(
                    current,
                    apiBaseUrl, apiKey != null, unmaskedSecret(apiKey), clearApiKey, wireProtocol, defaultModel, startInstruction,
                    DEFAULT_WIRE_PROTOCOL, DEFAULT_MODEL_ID, batch::put, batch::remove, ::handleOriginChange,
                    KEY_MODEL_PROFILES, KEY_ACTIVE_MODEL_PROFILE_ID, KEY_API_BASE_URL, KEY_API_KEY,
                    KEY_WIRE_PROTOCOL, KEY_DEFAULT_MODEL, KEY_START_INSTRUCTION,
                )
            }
            readGatewayConfigUnlocked(batch::get)
        }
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
        val f = File(storageDir, FILE_MEMORY_MD)
        AtomicFileSupport.writeAtomically(f, content.toByteArray(StandardCharsets.UTF_8), syncFd)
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
        val f = File(storageDir, FILE_USER_MD)
        AtomicFileSupport.writeAtomically(f, content.toByteArray(StandardCharsets.UTF_8), syncFd)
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

    internal fun searchSessions(
        query: String,
        limit: Int = 20,
        offset: Int = 0,
        includeArchived: Boolean = false,
        activeAccount: PcSessionContextSupport.AgentHubAccountScope? = null,
    ): List<SessionSearchSupport.SessionSearchHit> =
        SessionSearchSupport.searchSessions(listSessions(), query, limit, offset, includeArchived, activeAccount)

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

    internal fun getSessionEpoch(sessionId: String): Long = synchronized(sessionIoLock) {
        sessionEpochs.current(sessionId)
    }

    internal fun bumpSessionEpoch(sessionId: String): Long = synchronized(sessionIoLock) {
        sessionEpochs.bump(sessionId)
    }

    fun appendSessionTurn(sessionId: String, modelId: String, userText: String, assistantText: String): StoredSessionRecord {
        val now = System.currentTimeMillis()
        return (appendStructuredMessages(
            sessionId = sessionId, modelId = modelId,
            newMessages = listOf(
                StoredSessionMessage(role = "user", content = userText, timestampMs = now),
                StoredSessionMessage(role = "assistant", content = assistantText, timestampMs = now + 1),
            ),
            titleHint = userText,
        ) as SessionAppendResult.Appended).session
    }

    internal fun appendStructuredMessages(
        sessionId: String,
        modelId: String,
        newMessages: List<StoredSessionMessage>,
        todos: List<StoredTodoItem>? = null,
        titleHint: String? = null,
        activeAccount: PcSessionContextSupport.AgentHubAccountScope? = null,
        expectedEpoch: Long? = null,
        allowedTools: List<String>? = null,
        generationParams: WireGenerationParams? = null,
        updateGenerationParams: Boolean = false,
        harnessMode: String? = null,
    ): SessionAppendResult = synchronized(sessionIoLock) {
        if (expectedEpoch != null && !sessionEpochs.matches(sessionId, expectedEpoch)) {
            return@synchronized SessionAppendResult.Fenced(expectedEpoch, sessionEpochs.current(sessionId))
        }
        val previous = ensureSessionsLoaded()
        val (updated, all) = SessionStoreSupport.appendStructuredMessagesToList(
            previous, sessionId, modelId, newMessages, todos, titleHint, activeAccount, allowedTools,
            generationParams, updateGenerationParams, harnessMode,
        )
        commitSessionUpdate(updated, previous, all)
        SessionAppendResult.Appended(updated)
    }

    internal fun persistSessionAllowedTools(
        sessionId: String,
        allowedTools: List<String>,
        expectedEpoch: Long,
    ): Boolean = synchronized(sessionIoLock) {
        if (!sessionEpochs.matches(sessionId, expectedEpoch)) return@synchronized false
        val previous = ensureSessionsLoaded()
        val idx = previous.indexOfFirst { it.id == sessionId }
        if (idx < 0) return@synchronized false
        val current = previous[idx]
        val normalized = SessionStoreSupport.normalizeAllowedTools(current.allowedTools + allowedTools)
        if (normalized == current.allowedTools) return@synchronized true
        val updated = current.copy(allowedTools = normalized, updatedAt = maxOf(System.currentTimeMillis(), current.updatedAt))
        val mutable = previous.toMutableList()
        mutable[idx] = updated
        commitSessionUpdate(updated, previous, SessionStoreSupport.retainSessions(mutable))
        true
    }

    fun patchSessionMetadata(
        sessionId: String,
        title: String? = null,
        pinned: Boolean? = null,
        archived: Boolean? = null,
        groupId: String? = null,
        modelId: String? = null,
        harnessMode: String? = null,
        executionPlane: String? = null,
        strengthProfile: String? = null,
        todos: List<StoredTodoItem>? = null,
        effort: String? = null,
        allowedTools: List<String>? = null,
        generationParams: WireGenerationParams? = null,
        updateGenerationParams: Boolean = false,
    ): StoredSessionRecord? = synchronized(sessionIoLock) {
        val previous = ensureSessionsLoaded()
        val (updated, all) = SessionStoreSupport.patchMetadataInList(
            previous, sessionId,
            title = title, pinned = pinned, archived = archived, groupId = groupId, modelId = modelId,
            harnessMode = harnessMode, executionPlane = executionPlane,
            strengthProfile = strengthProfile, todos = todos, effort = effort,
            allowedTools = allowedTools, generationParams = generationParams,
            updateGenerationParams = updateGenerationParams,
        ) ?: return@synchronized null
        commitSessionUpdate(updated, previous, all)
        updated
    }

    fun canTruncateSession(
        sessionId: String,
        keepCount: Int? = null,
        beforeEntryId: String? = null,
        afterEntryId: String? = null,
    ): Boolean = synchronized(sessionIoLock) {
        val current = ensureSessionsLoaded().firstOrNull { it.id == sessionId }
            ?: return@synchronized false
        SessionStoreSupport.resolveTruncatedMessages(current, keepCount, beforeEntryId, afterEntryId) != null
    }

    fun truncateSession(
        sessionId: String,
        keepCount: Int? = null,
        beforeEntryId: String? = null,
        afterEntryId: String? = null,
    ): StoredSessionRecord? = (truncateSessionWithEpoch(sessionId, keepCount, beforeEntryId, afterEntryId) as? SessionTruncateResult.Truncated)?.session

    internal fun truncateSessionWithEpoch(
        sessionId: String,
        keepCount: Int? = null,
        beforeEntryId: String? = null,
        afterEntryId: String? = null,
        expectedEpoch: Long? = null,
    ): SessionTruncateResult = synchronized(sessionIoLock) {
        if (expectedEpoch != null && !sessionEpochs.matches(sessionId, expectedEpoch)) {
            return@synchronized SessionTruncateResult.Fenced(expectedEpoch, sessionEpochs.current(sessionId))
        }
        val previous = ensureSessionsLoaded()
        val existing = previous.toMutableList()
        val idx = existing.indexOfFirst { it.id == sessionId }
        if (idx < 0) return@synchronized SessionTruncateResult.NotFound(sessionEpochs.current(sessionId))
        val current = existing[idx]
        val sliced = SessionStoreSupport.resolveTruncatedMessages(current, keepCount, beforeEntryId, afterEntryId)
            ?: return@synchronized SessionTruncateResult.NotFound(sessionEpochs.current(sessionId))
        val projectedTodos = SessionMutationFencing.projectTodosForKeptPrefix(current.messages, sliced, current.todos)
        val updated = current.copy(messages = sliced, todos = projectedTodos, updatedAt = maxOf(System.currentTimeMillis(), current.updatedAt))
        existing[idx] = updated
        val next = SessionStoreSupport.retainSessions(existing)
        commitSessionUpdate(updated, previous, next)
        SessionTruncateResult.Truncated(updated, sessionEpochs.bump(sessionId))
    }

    fun branchSession(sourceSessionId: String, entryId: String, newSessionId: String? = null, newTitle: String? = null): StoredSessionRecord? =
        (branchSessionWithResult(sourceSessionId, entryId, newSessionId, newTitle) as? BranchSessionResult.Success)?.session

    fun branchSessionWithResult(
        sourceSessionId: String,
        entryId: String,
        newSessionId: String? = null,
        newTitle: String? = null,
        beforeEntry: Boolean = false,
        groupId: String? = null,
    ): BranchSessionResult = synchronized(sessionIoLock) {
        val previous = ensureSessionsLoaded()
        val result = SessionStoreSupport.branchSessionInList(previous, sourceSessionId, entryId, newSessionId, newTitle, beforeEntry, groupId)
        if (result is BranchSessionResult.Success) {
            SessionMutationFencing.requireBranchRetainsSource(result, sourceSessionId)
            commitSessionUpdate(result.session, previous, result.allSessions)
        }
        result
    }

    internal fun exportSessionMarkdown(
        sessionId: String,
        activeAccount: PcSessionContextSupport.AgentHubAccountScope? = null,
    ): Pair<String, String>? =
        getSession(sessionId)?.let { SessionStoreSupport.exportSessionMarkdown(it, activeAccount) }

    fun deleteSession(sessionId: String): Boolean = synchronized(sessionIoLock) {
        sessionEpochs.bump(sessionId)
        val previous = ensureSessionsLoaded()
        val filtered = previous.filterNot { it.id == sessionId }
        if (filtered.size == previous.size) return@synchronized false
        sessionDiskStore.deleteSession(sessionId)
        synchronized(sessionStateLock) {
            sessionsSnapshot = filtered
        }
        sessionDiskStore.reconcilePendingEvictions()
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
        if (updated.id !in nextIds) {
            throw SessionCapacityExceededException()
        }
        sessionDiskStore.writeSession(updated)
        val evictedIds = previous.mapNotNull { old -> old.id.takeIf { it !in nextIds } }
        val unpersistedFailures = sessionDiskStore.evictSessions(evictedIds)
        for (evictedId in evictedIds) {
            if (evictedId !in unpersistedFailures) {
                sessionEpochs.bump(evictedId)
            }
        }
        val published = if (unpersistedFailures.isEmpty()) {
            next
        } else {
            next + previous.filter { it.id in unpersistedFailures }
        }
        synchronized(sessionStateLock) {
            sessionsSnapshot = published
        }
        if (unpersistedFailures.isNotEmpty()) {
            throw IOException("Failed to persist eviction state for sessions: ${unpersistedFailures.joinToString()}")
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
        private const val KEY_MAGPIE_ENABLED = "magpie_plugin_enabled"
        private const val KEY_MAGPIE_REUSE_PRIMARY = "magpie_plugin_reuse_primary"
        private const val KEY_MAGPIE_BASE_URL = "magpie_plugin_base_url"
        private const val KEY_MAGPIE_API_KEY = "magpie_plugin_api_key"
        private const val KEY_MAGPIE_CF_ID = "magpie_plugin_cf_id"
        private const val KEY_MAGPIE_CF_SECRET = "magpie_plugin_cf_secret"
        private const val KEY_MAGPIE_PINNED_ACCOUNT = "magpie_plugin_pinned_account"
        private const val KEY_MAGPIE_MCP_SERVERS = "magpie_plugin_mcp_servers"
        private const val KEY_MAGPIE_CREDENTIAL_ORIGIN = "magpie_plugin_credential_origin"
        private const val KEY_MAGPIE_BOUND_ORIGIN = "magpie_plugin_bound_origin"

        private fun applyMapBatch(backingMap: MutableMap<String, String>, entries: Map<String, String?>) {
            for ((k, v) in entries) if (v == null) backingMap.remove(k) else backingMap[k] = v
        }

        private fun maskApiKey(key: String): String = SecureConfigCrypto.maskApiKey(key)

        @JvmStatic
        fun computeAgentHubAuthFingerprint(token: String, cookie: String): String =
            SecureConfigCrypto.computeAgentHubAuthFingerprint(token, cookie)

        @JvmStatic
        fun shouldSuppressDuplicatePush(hermesInstalled: Boolean, handoffCompleted: Boolean): Boolean =
            NotificationOwnerHandoff.shouldSuppressDuplicatePush(hermesInstalled, handoffCompleted)

        @JvmStatic
        fun generateJvmTestKey(): SecretKey = SecureConfigCrypto.generateJvmTestKey()

        @JvmStatic
        fun encryptValue(plaintext: String, key: SecretKey, aad: String = OSMAT_PACKAGE): String =
            SecureConfigCrypto.encryptValue(plaintext, key, aad)

        @JvmStatic
        fun decryptValue(envelope: String, key: SecretKey, aad: String = OSMAT_PACKAGE): String =
            SecureConfigCrypto.decryptValue(envelope, key, aad)

        private val singletonLock = Any()
        @Volatile private var sharedInstance: SecureConfigStore? = null

        @JvmStatic
        fun getInstance(context: Context): SecureConfigStore =
            sharedInstance ?: synchronized(singletonLock) {
                sharedInstance ?: SecureConfigStore(context.applicationContext).also { sharedInstance = it }
            }
    }
}
