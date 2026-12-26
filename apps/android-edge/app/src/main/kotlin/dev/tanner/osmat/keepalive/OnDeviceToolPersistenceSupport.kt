package dev.tanner.osmat.keepalive

import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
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
}
