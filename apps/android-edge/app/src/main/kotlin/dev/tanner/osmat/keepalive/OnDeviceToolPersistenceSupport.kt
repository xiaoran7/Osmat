package dev.tanner.osmat.keepalive

import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionAppendResult
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Cohesive tool persistence formatting and private memory envelope redaction helpers
 * extracted from [OnDeviceAgentRunner].
 *
 * Author: Tanner
 */
internal object OnDeviceToolPersistenceSupport {
    private const val DEFAULT_MEMORY_VIEW_ENTRYPOINT = "GET /v1/memory"
    private val SAFE_MEMORY_ACTION_RE = Regex("^[a-zA-Z0-9_-]{1,24}$")
    private const val DEFAULT_MAX_PERSIST_CHARS = 16_000
    private const val DEFAULT_ABORT_MESSAGE = "Run aborted."

    data class PersistedToolOutcome(
        val content: String,
        val isError: Boolean,
        val imageCount: Int,
    )

    fun isRedactedMemoryEnvelopeJson(raw: String): Boolean {
        val obj = Json.parseObjectOrNull(raw) ?: return false
        return obj["redacted"].boolOrNull() == true &&
            obj["name"].strOrNull()?.isNotBlank() == true &&
            obj["view"].strOrNull()?.isNotBlank() == true
    }

    fun buildRedactedMemoryEnvelope(
        arguments: JsonObject,
        rawOutput: String? = null,
        ok: Boolean? = null,
    ): JsonObject {
        val parsedOut = rawOutput?.let { Json.parseObjectOrNull(it) }
        val rawTarget = parsedOut?.get("target").strOrNull() ?: arguments["target"].strOrNull()
        val name = when (rawTarget?.trim()?.lowercase()) {
            "user", "user.md" -> "USER.md"
            else -> "MEMORY.md"
        }
        val rawAction = (arguments["operation"].strOrNull() ?: arguments["action"].strOrNull())?.trim().orEmpty()
        val action = rawAction.takeIf { SAFE_MEMORY_ACTION_RE.matches(it) }?.lowercase().orEmpty()
        val summary = when {
            ok == null && action.isNotEmpty() -> "Private memory $action (body redacted)"
            ok == null -> "Private memory call redacted by default"
            action.isNotEmpty() -> "Private memory $action (${if (ok) "ok" else "failed"}, body redacted)"
            else -> "Private memory output redacted by default"
        }
        return buildJsonObject {
            put("redacted", true)
            put("name", name)
            put("summary", summary)
            put("view", DEFAULT_MEMORY_VIEW_ENTRYPOINT)
        }
    }

    fun buildPersistedToolOutcome(
        toolName: String,
        isRemotePcCall: Boolean,
        pcAccountChanged: Boolean,
        pcAccountBefore: AgentHubAccountScope?,
        checkpointSanitizedAfter: PcSessionContextSupport.SanitizedToolResult?,
        sseOutput: String,
        toolOk: Boolean,
        hasScreenshot: Boolean,
        maxChars: Int = DEFAULT_MAX_PERSIST_CHARS,
    ): PersistedToolOutcome {
        if (pcAccountChanged) {
            return PersistedToolOutcome(
                content = PcSessionContextSupport.redactedCrossAccountToolContent(toolName),
                isError = true,
                imageCount = 0,
            )
        }
        if (checkpointSanitizedAfter != null) {
            return PersistedToolOutcome(
                content = checkpointSanitizedAfter.content.take(maxChars),
                isError = checkpointSanitizedAfter.isError,
                imageCount = if (hasScreenshot) 1 else 0,
            )
        }
        val persistedContent = when {
            toolName == "pc_control" -> compactPcControlForPersistence(
                PcSessionContextSupport.tagPcControlOutputForAccount(sseOutput, pcAccountBefore),
                maxChars,
            )
            isRemotePcCall -> PcSessionContextSupport.tagPcControlOutputForAccount(sseOutput, pcAccountBefore).take(maxChars)
            else -> sseOutput.take(maxChars)
        }
        return PersistedToolOutcome(
            content = persistedContent,
            isError = !toolOk,
            imageCount = if (hasScreenshot) 1 else 0,
        )
    }

    fun checkRemotePcAccountFence(
        toolName: String,
        expectedAccount: AgentHubAccountScope?,
        activeAccount: AgentHubAccountScope?,
    ): Triple<String, Boolean, String>? {
        if (!PcSessionContextSupport.isRemotePcToolName(toolName)) return null
        if (expectedAccount != null &&
            expectedAccount.isConfigured &&
            activeAccount != null &&
            activeAccount.isConfigured &&
            activeAccount == expectedAccount
        ) {
            return null
        }
        val payload = buildJsonObject {
            put("ok", false)
            put("code", "CROSS_ACCOUNT_BLOCKED")
            put("tool", toolName.trim().ifEmpty { "pc_control" })
            put("error", "Remote PC tool blocked because the active AgentHub account changed or signed out.")
        }.toString()
        return Triple("blocked", false, payload)
    }

    /**
     * Synthesizes error tool results for any assistant [SecureConfigStore.StoredToolCall]
     * staged in [pendingPersist] that does not yet have a matching tool-role message.
     *
     * Idempotent across repeated invocations and safe when [pendingPersist] is empty
     * (e.g. cleared by a fenced append).
     */
    fun appendAbortedToolResults(
        pendingPersist: MutableList<SecureConfigStore.StoredSessionMessage>,
        abortMessage: String,
        timestampMs: Long = System.currentTimeMillis(),
    ): Int {
        if (pendingPersist.isEmpty()) return 0
        val resolvedCallIds = HashSet<String>()
        for (msg in pendingPersist) {
            if (SessionStoreSupport.isToolRole(msg.role)) {
                val cid = msg.toolCallId.trim()
                if (cid.isNotEmpty()) resolvedCallIds.add(cid)
            }
        }
        val missingCalls = ArrayList<SecureConfigStore.StoredToolCall>()
        for (msg in pendingPersist) {
            if (msg.role == "assistant" && msg.toolCalls.isNotEmpty()) {
                for (call in msg.toolCalls) {
                    val cid = call.id.trim()
                    if (cid.isNotEmpty() && resolvedCallIds.add(cid)) {
                        missingCalls.add(call)
                    }
                }
            }
        }
        if (missingCalls.isEmpty()) return 0
        val resolvedMsg = abortMessage.trim().ifEmpty { DEFAULT_ABORT_MESSAGE }
        val payload = buildJsonObject {
            put("ok", false)
            put("code", "RUN_ABORTED")
            put("aborted", true)
            put("error", resolvedMsg)
        }.toString()
        for (call in missingCalls) {
            pendingPersist.add(
                SecureConfigStore.StoredSessionMessage(
                    role = "tool",
                    content = payload,
                    timestampMs = timestampMs,
                    entryId = "${call.id}_res",
                    toolCallId = call.id,
                    toolName = call.name,
                    isError = true,
                ),
            )
        }
        return missingCalls.size
    }

    fun readLiveAllowedTools(
        configStore: SecureConfigStore,
        sessionId: String,
        expectedEpoch: Long,
    ): Set<String> =
        if (configStore.getSessionEpoch(sessionId) == expectedEpoch) {
            configStore.getSession(sessionId)?.allowedTools.orEmpty().toSet()
        } else {
            emptySet()
        }

    fun persistAllowedToolGrant(
        configStore: SecureConfigStore,
        sessionId: String,
        toolName: String,
        expectedEpoch: Long,
        createSessionWithGrant: () -> SessionAppendResult,
    ) {
        if (!configStore.persistSessionAllowedTools(sessionId, listOf(toolName), expectedEpoch)) {
            createSessionWithGrant()
        }
    }
}
