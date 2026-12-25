package dev.tanner.osmat.keepalive

import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.NowPlayingController
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Locale

/**
 * Pure helper & tool-dispatch routines for [OnDeviceAgentRunner]:
 * - Tool specification registry, tool execution dispatch, and system prompt builder
 * - Multimodal image/screenshot extraction, structured history rehydration with dangling-call repair
 * - Configurable threshold & overflow-recovery compaction, repeat-call signatures, and HITL approval rules
 *
 * Author: Tanner
 */
internal object OnDeviceAgentHelpers {

    private val json = Json { ignoreUnknownKeys = true }
    private val VALID_IMAGE_MIMES = setOf("image/png", "image/jpeg", "image/webp", "image/gif")
    private const val MAX_IMAGE_FILE_BYTES = 5 * 1024 * 1024
    private const val MAX_IMAGE_TOTAL_BYTES = 20 * 1024 * 1024
    const val MAX_SINGLE_IMAGE_B64_CHARS = 7 * 1024 * 1024
    private const val FOLD_TOOL_RESULT_CHAR_THRESHOLD = 240
    private const val CHECKPOINT_HEADER = "[Context Checkpoint Summary]\n"
    private const val PC_SESSION_CHECKPOINT_LINE_PREFIX = "pc_control read_session: "
    private val WHITESPACE_RE = Regex("\\s+")
    private val GENERIC_CALL_ID_RE = Regex("^(?:call|toolu|fc|gemini_call|c)[_-]?\\d+$", RegexOption.IGNORE_CASE)

    private val CONTEXT_OVERFLOW_RE = Regex(
        """(?:context_length_exceeded|prompt is too long|maximum context length|too many tokens|exceeds.*context window|input.*too long|request_too_large|max_tokens.*exceeded|token limit)""",
        RegexOption.IGNORE_CASE,
    )

    private val HIGH_RISK_SHELL_RE = Regex(
        """(?:\brm\s+-[a-z]*(?:r[a-z]*f|f[a-z]*r)\b|\bdd\s+[^\n]*\bof=|\bdd\s+|\bmkfs(?:\.[a-z0-9]+)?\b|\breboot\b|\bpoweroff\b|\bshutdown\b|\bpm\s+uninstall\b|\bam\s+force-stop\b|\bchmod\s+-R\s+777\b|\bgit\s+(?:push\s+--force|reset\s+--hard|clean\s+-[a-z]*f)\b|(?:curl|wget)[^\n|]*\|\s*(?:sh|bash|ash|zsh)\b|\bsettings\s+(?:-\S+\s+\S+\s+)*(?:put|delete|reset)\b|\bdevice_config\s+(?:put|delete|reset)\b|\bcmd\s+(?!package\s+(?:resolve-activity|list|path|dump)(?:\s|$))\S+)""",
        RegexOption.IGNORE_CASE,
    )

    private val STRICT_APPROVAL_TOOLS = setOf(
        "exec_shell", "termux_exec", "write_file", "edit_file", "delete_file", "phone_screen_act", "phone_screen_launch", "pc_control",
    )

    data class RehydratedHistory(
        val messages: ArrayList<PhoneDirectWireClient.AgentMessage>,
        val usedToolCallIds: MutableSet<String>,
    )

    data class CompactionOutcome(
        val compacted: Boolean,
        val tokensBefore: Int,
        val tokensAfter: Int,
        val summary: String,
    )

    data class ToolApprovalRequirement(val code: String, val risk: String, val reason: String)

    data class ToolRuntimeDeps(
        val configStore: SecureConfigStore,
        val posixShell: EmbeddedPosixShell,
        val shizukuExecutor: ShizukuStepExecutor?,
        val nowPlayingController: NowPlayingController?,
        val magpieClient: MagpieCloudGatewayClient?,
        val dovetClient: DovetGatewayClient?,
        val crossDeviceBridge: AndroidCrossDeviceBridge?,
    )

    fun sanitizeIncomingImages(rawArray: JsonArray?): List<PhoneDirectWireClient.WireImageAttachment> {
        if (rawArray == null || rawArray.isEmpty()) return emptyList()
        val out = ArrayList<PhoneDirectWireClient.WireImageAttachment>()
        var total = 0
        for (item in rawArray) {
            val obj = item.objOrNull() ?: continue
            val mediaType = obj["mediaType"].strOrNull()?.trim()?.lowercase(Locale.US).orEmpty()
            val rawData = obj["dataBase64"].strOrNull().orEmpty()
            val cleanedData = if (rawData.any { it.isWhitespace() }) WHITESPACE_RE.replace(rawData, "") else rawData
            if (mediaType !in VALID_IMAGE_MIMES || cleanedData.isEmpty()) continue
            val bytes = cleanedData.trimEnd('=').length * 3 / 4
            total += bytes
            if (bytes > MAX_IMAGE_FILE_BYTES || total > MAX_IMAGE_TOTAL_BYTES) return emptyList()
            val name = obj["name"].strOrNull()?.trim()?.take(120)?.takeIf { it.isNotEmpty() }
            out.add(PhoneDirectWireClient.WireImageAttachment(mediaType = mediaType, dataBase64 = cleanedData, name = name))
        }
        return out
    }

    fun detectImageMimeFromBase64(base64: String, fallbackMime: String? = null): String {
        val head = base64.trimStart().take(12)
        return when {
            head.startsWith("iVBOR") -> "image/png"
            head.startsWith("/9j/") -> "image/jpeg"
            head.startsWith("UklGR") -> "image/webp"
            head.startsWith("R0lGOD") -> "image/gif"
            else -> fallbackMime?.trim()?.lowercase(Locale.US)?.takeIf { it in VALID_IMAGE_MIMES } ?: "image/jpeg"
        }
    }

    fun extractScreenshotAttachment(
        rawJson: String,
        toolName: String,
    ): Pair<String, PhoneDirectWireClient.WireImageAttachment?> {
        if (!rawJson.contains("\"screenshotBase64\"")) return rawJson to null
        val parsed = json.parseObjectOrNull(rawJson) ?: return rawJson to null
        val b64Raw = parsed["screenshotBase64"].strOrNull()?.trim().orEmpty()
        if (b64Raw.isEmpty()) return stripScreenshotBlobForSse(rawJson) to null
        val cleanedB64 = if (b64Raw.any { it.isWhitespace() }) WHITESPACE_RE.replace(b64Raw, "") else b64Raw
        if (cleanedB64.length > MAX_SINGLE_IMAGE_B64_CHARS) return stripScreenshotBlobForSse(rawJson) to null
        val mime = detectImageMimeFromBase64(cleanedB64, parsed["screenshotMime"].strOrNull())
        val ext = when (mime) { "image/png" -> "png"; "image/webp" -> "webp"; "image/gif" -> "gif"; else -> "jpg" }
        val strippedForModel = buildJsonObject {
            for ((k, v) in parsed) {
                if (k == "screenshotBase64") put("screenshotAttached", true) else put(k, v)
            }
        }.toString()
        return strippedForModel to PhoneDirectWireClient.WireImageAttachment(mime, cleanedB64, "$toolName-screen.$ext")
    }

    fun stripScreenshotBlobForSse(rawJson: String): String {
        if (!rawJson.contains("\"screenshotBase64\"")) return rawJson
        val parsed = json.parseObjectOrNull(rawJson) ?: return rawJson
        if ("screenshotBase64" !in parsed) return rawJson
        return buildJsonObject {
            for ((k, v) in parsed) {
                if (k == "screenshotBase64") put("screenshotOmitted", true) else put(k, v)
            }
        }.toString()
    }

    fun clearPriorToolImages(conversation: MutableList<PhoneDirectWireClient.AgentMessage>) {
        for (i in conversation.indices) {
            val msg = conversation[i]
            if (msg is PhoneDirectWireClient.AgentMessage.ToolResult && msg.images.isNotEmpty()) {
                conversation[i] = msg.copy(images = emptyList())
            }
        }
    }

    fun rehydrateConversation(
        storedMessages: List<SecureConfigStore.StoredSessionMessage>,
        maxSeedMessages: Int = SessionStoreSupport.MAX_STRUCTURED_MESSAGES_PER_SESSION,
        activeAgentHubAccount: AgentHubAccountScope? = null,
    ): RehydratedHistory {
        val out = ArrayList<PhoneDirectWireClient.AgentMessage>(minOf(storedMessages.size, maxSeedMessages) + 8)
        val usedIds = HashSet<String>()
        if (storedMessages.isEmpty()) return RehydratedHistory(out, usedIds)

        val history = SessionStoreSupport.trimMessagesAtTurnBoundary(
            storedMessages,
            maxSeedMessages,
            activeAccount = activeAgentHubAccount,
        )
        val pendingCalls = LinkedHashMap<String, String>()

        fun flushDanglingCalls() {
            for ((cid, tName) in pendingCalls) {
                out.add(PhoneDirectWireClient.AgentMessage.ToolResult(cid, "[Tool execution interrupted before completion]", isError = true, toolName = tName))
            }
            pendingCalls.clear()
        }

        for ((i, m) in history.withIndex()) {
            val role = m.role.trim().lowercase(Locale.US)
            when {
                SessionStoreSupport.isToolRole(role) -> {
                    val cid = m.toolCallId.trim()
                    if (cid.isNotEmpty() && pendingCalls.containsKey(cid)) {
                        val expectedName = pendingCalls.remove(cid).orEmpty()
                        val resolvedName = m.toolName.ifBlank { expectedName }
                        val checkMsg = if (m.toolName.isBlank() && resolvedName.isNotBlank()) m.copy(toolName = resolvedName) else m
                        when {
                            PcSessionContextSupport.isContextCheckpointToolName(resolvedName) -> {
                                val sanitized = PcSessionContextSupport.sanitizeContextCheckpointContentForAccount(
                                    m.content,
                                    m.isError,
                                    activeAgentHubAccount,
                                )
                                out.add(PhoneDirectWireClient.AgentMessage.ToolResult(cid, sanitized.content, sanitized.isError, resolvedName))
                            }
                            PcSessionContextSupport.isToolMessageVisibleForAccount(checkMsg, activeAgentHubAccount) -> {
                                out.add(PhoneDirectWireClient.AgentMessage.ToolResult(cid, m.content, m.isError, resolvedName))
                            }
                            else -> {
                                out.add(
                                    PhoneDirectWireClient.AgentMessage.ToolResult(
                                        toolCallId = cid,
                                        content = PcSessionContextSupport.redactedCrossAccountToolContent(resolvedName),
                                        isError = true,
                                        toolName = resolvedName,
                                    ),
                                )
                            }
                        }
                    }
                }
                role == "compaction" -> {
                    flushDanglingCalls()
                    compactConversation(
                        "",
                        out,
                        m.keepRecentTurns,
                        !m.foldOnly,
                        m.content,
                        replay = true,
                        context = m.checkpointContext,
                        activeAgentHubAccount = activeAgentHubAccount,
                    )
                }
                role == "user" -> {
                    flushDanglingCalls()
                    if (m.content.isNotEmpty()) out.add(PhoneDirectWireClient.AgentMessage.User(content = m.content))
                }
                role == "assistant" -> {
                    flushDanglingCalls()
                    val calls = m.toolCalls.mapIndexed { idx, tc ->
                        val cid = tc.id.trim().ifEmpty { "hist_${i}_$idx" }
                        usedIds.add(cid)
                        PhoneDirectWireClient.AgentToolCall(
                            id = cid,
                            name = tc.name,
                            argumentsJson = tc.argumentsJson.ifBlank { "{}" },
                            arguments = json.parseObjectOrNull(tc.argumentsJson) ?: buildJsonObject {},
                            thoughtSignature = tc.thoughtSignature,
                        )
                    }
                    val thinkingBlocks = m.thinkingBlocks.map { PhoneDirectWireClient.AgentThinkingBlock(it.thinking, it.signature, it.redactedData) }
                    if (m.content.isNotEmpty() || calls.isNotEmpty() || thinkingBlocks.isNotEmpty() || m.reasoningContent.isNotEmpty()) {
                        out.add(PhoneDirectWireClient.AgentMessage.Assistant(m.content, calls, thinkingBlocks, m.reasoningContent))
                        for (tc in calls) pendingCalls[tc.id] = tc.name
                    }
                }
            }
        }
        flushDanglingCalls()
        return RehydratedHistory(out, usedIds)
    }

    fun sanitizeConversationForAccount(
        messages: List<PhoneDirectWireClient.AgentMessage>,
        activeAccount: AgentHubAccountScope?,
        toolResultAccounts: Map<String, AgentHubAccountScope?> = emptyMap(),
    ): List<PhoneDirectWireClient.AgentMessage> {
        if (activeAccount == null) return messages.toList()
        val toolCallNames = HashMap<String, String>()
        val out = ArrayList<PhoneDirectWireClient.AgentMessage>(messages.size)
        for (msg in messages) {
            when (msg) {
                is PhoneDirectWireClient.AgentMessage.Assistant -> {
                    for (tc in msg.toolCalls) {
                        if (tc.id.isNotBlank() && tc.name.isNotBlank()) toolCallNames[tc.id] = tc.name
                    }
                    out.add(msg)
                }
                is PhoneDirectWireClient.AgentMessage.ToolResult -> {
                    val resolvedName = msg.toolName.ifBlank { toolCallNames[msg.toolCallId].orEmpty() }
                    when {
                        PcSessionContextSupport.isContextCheckpointToolName(resolvedName) -> {
                            val sanitized = PcSessionContextSupport.sanitizeContextCheckpointContentForAccount(
                                msg.content,
                                msg.isError,
                                activeAccount,
                            )
                            out.add(
                                if (!sanitized.redacted) {
                                    msg
                                } else {
                                    PhoneDirectWireClient.AgentMessage.ToolResult(
                                        toolCallId = msg.toolCallId,
                                        content = sanitized.content,
                                        isError = sanitized.isError,
                                        toolName = resolvedName,
                                        images = emptyList(),
                                    )
                                },
                            )
                        }
                        !PcSessionContextSupport.isRemotePcToolName(resolvedName) &&
                            resolvedName.isNotEmpty() &&
                            !PcSessionContextSupport.payloadHasMismatchedAccountTag(msg.content, activeAccount) -> out.add(msg)
                        else -> {
                            val visible = when {
                                !activeAccount.isConfigured -> false
                                toolResultAccounts.containsKey(msg.toolCallId) -> {
                                    val owner = toolResultAccounts[msg.toolCallId]
                                    owner != null && owner.isConfigured && owner == activeAccount
                                }
                                else -> PcSessionContextSupport.isToolMessageVisibleForAccount(
                                    SecureConfigStore.StoredSessionMessage(
                                        role = "tool",
                                        content = msg.content,
                                        toolName = resolvedName,
                                    ),
                                    activeAccount,
                                )
                            }
                            if (visible) {
                                out.add(msg)
                            } else {
                                out.add(
                                    PhoneDirectWireClient.AgentMessage.ToolResult(
                                        toolCallId = msg.toolCallId,
                                        content = PcSessionContextSupport.redactedCrossAccountToolContent(resolvedName),
                                        isError = true,
                                        toolName = resolvedName,
                                        images = emptyList(),
                                    ),
                                )
                            }
                        }
                    }
                }
                is PhoneDirectWireClient.AgentMessage.User -> {
                    if (msg.checkpointSummary != null && msg.content.contains(PC_SESSION_CHECKPOINT_LINE_PREFIX)) {
                        val filtered = msg.content.lines().filter { line ->
                            if (!line.startsWith(PC_SESSION_CHECKPOINT_LINE_PREFIX)) {
                                true
                            } else if (!activeAccount.isConfigured) {
                                false
                            } else {
                                val rawObj = line.removePrefix(PC_SESSION_CHECKPOINT_LINE_PREFIX).trim()
                                val obj = json.parseObjectOrNull(rawObj)
                                obj != null && PcSessionContextSupport.pcSessionMatchesAccount(obj, activeAccount)
                            }
                        }.joinToString("\n")
                        out.add(if (filtered == msg.content) msg else msg.copy(content = filtered))
                    } else {
                        out.add(msg)
                    }
                }
            }
        }
        return out
    }

    fun normalizeUniqueToolCallId(rawId: String, turn: Int, index: Int, usedIds: MutableSet<String>): String {
        val clean = rawId.trim()
        var candidate = when {
            clean.isEmpty() -> "t${turn}_call_${index + 1}"
            clean in usedIds || GENERIC_CALL_ID_RE.matches(clean) || clean.length <= 8 -> "t${turn}_$clean"
            else -> clean
        }
        var suffix = 2
        while (!usedIds.add(candidate)) {
            candidate = "t${turn}_${clean.ifEmpty { "call_${index + 1}" }}_$suffix"
            suffix += 1
        }
        return candidate
    }

    fun buildStableArgsSignature(toolName: String, args: JsonObject): String = "$toolName:${canonicalJson(args)}"

    private fun canonicalJson(el: JsonElement): String = when (el) {
        is JsonObject -> el.entries.sortedBy { it.key }.joinToString(prefix = "{", postfix = "}", separator = ",") { (k, v) -> "${JsonPrimitive(k)}:${canonicalJson(v)}" }
        is JsonArray -> el.joinToString(prefix = "[", postfix = "]", separator = ",") { canonicalJson(it) }
        else -> el.toString()
    }

    fun estimateContextWindow(modelId: String): Int {
        val lower = modelId.lowercase(Locale.US)
        return if (lower.contains("gemini") || lower.contains("claude") || lower.contains("gpt-5")) 200_000 else 128_000
    }

    fun estimateConversationTokens(
        systemPrompt: String,
        messages: List<PhoneDirectWireClient.AgentMessage>,
        protocol: PhoneDirectWireClient.WireProtocol? = null,
    ): Int {
        var chars = systemPrompt.length
        for (m in messages) {
            when (m) {
                is PhoneDirectWireClient.AgentMessage.User -> chars += m.content.length + 16 + m.images.size * 4096
                is PhoneDirectWireClient.AgentMessage.Assistant -> {
                    chars += m.content.length + 16
                    if (protocol == null || protocol == PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS) {
                        chars += m.reasoningContent.length
                    }
                    if (protocol == null || protocol == PhoneDirectWireClient.WireProtocol.MESSAGES) {
                        for (tb in m.thinkingBlocks) chars += tb.thinking.length + tb.signature.length + tb.redactedData.length
                    }
                    for (tc in m.toolCalls) {
                        chars += tc.id.length + tc.name.length + tc.argumentsJson.length + 24
                        if (protocol == PhoneDirectWireClient.WireProtocol.GEMINI) chars += tc.thoughtSignature.length
                    }
                }
                is PhoneDirectWireClient.AgentMessage.ToolResult -> chars += m.content.length + 24 + m.images.size * 4096
            }
        }
        return maxOf(16, (chars + 3) / 4)
    }

    fun isContextOverflowError(statusCode: Int, errorMessage: String?): Boolean =
        statusCode == 413 || (!errorMessage.isNullOrBlank() && CONTEXT_OVERFLOW_RE.containsMatchIn(errorMessage))

    fun compactConversation(
        systemPrompt: String,
        messages: MutableList<PhoneDirectWireClient.AgentMessage>,
        preserveRecentTurns: Int = 2,
        aggressive: Boolean = false,
        focus: String = "",
        replay: Boolean = false,
        onlyIfSmaller: Boolean = false,
        protocol: PhoneDirectWireClient.WireProtocol? = null,
        context: SecureConfigStore.StoredContext? = null,
        activeAgentHubAccount: AgentHubAccountScope? = null,
    ): CompactionOutcome {
        val tokensBefore = estimateConversationTokens(systemPrompt, messages, protocol)
        val previous = (messages.firstOrNull() as? PhoneDirectWireClient.AgentMessage.User)?.checkpointSummary
        val history = if (previous == null) messages else messages.drop(1)
        val users = history.indices.filter { history[it] is PhoneDirectWireClient.AgentMessage.User }
        val assistants = history.indices.filter { history[it] is PhoneDirectWireClient.AgentMessage.Assistant }
        val latest = assistants.lastOrNull()
        val lastBatch = latest?.let { history[it] as PhoneDirectWireClient.AgentMessage.Assistant }
        val protectedStart = assistants.getOrNull(assistants.size - preserveRecentTurns) ?: 0
        val userCut = users.getOrNull(users.size - preserveRecentTurns)
        val requestedCut = when {
            !aggressive -> 0
            userCut != null && userCut > 0 -> userCut
            assistants.size > preserveRecentTurns -> protectedStart
            else -> 0
        }
        // A steer can follow tool results that have not reached the model yet.
        val cut = if (latest != null && latest < requestedCut && !lastBatch?.toolCalls.isNullOrEmpty()) {
            minOf(protectedStart, latest)
        } else requestedCut
        val summary = if (replay) {
            focus.ifBlank { if (cut > 0) "Earlier turns compacted." else "" }
        } else buildString {
            previous?.takeLast(1200)?.let { appendLine(it) }
            history.take(cut).mapNotNull {
                when (it) {
                    is PhoneDirectWireClient.AgentMessage.User -> if (it.content.take(220) == context?.initialRequest) null else "user: ${it.content.take(180)}"
                    is PhoneDirectWireClient.AgentMessage.Assistant -> it.content.takeIf(String::isNotBlank)?.let { text -> "assistant: ${text.take(180)}" }
                    else -> null
                }
            }.takeLast(6).forEach { appendLine(it) }
            append(focus)
        }.trim().ifBlank { if (cut > 0) "Earlier turns compacted." else "" }
        val projected = ArrayList<PhoneDirectWireClient.AgentMessage>()
        if (summary.isNotBlank()) {
            val content = buildString {
                append(CHECKPOINT_HEADER)
                context?.initialRequest?.takeIf { it.isNotBlank() }?.let { appendLine("Initial request: $it") }
                PcSessionContextSupport.filterPcSessionsForAccount(context?.pcSessions.orEmpty(), activeAgentHubAccount)
                    .forEach { appendLine("$PC_SESSION_CHECKPOINT_LINE_PREFIX$it") }
                append(summary)
            }
            projected.add(PhoneDirectWireClient.AgentMessage.User(content, checkpointSummary = summary))
        }
        for (i in cut until history.size) {
            val msg = history[i]
            if (i < protectedStart && msg is PhoneDirectWireClient.AgentMessage.ToolResult &&
                !msg.isError && (msg.content.length > FOLD_TOOL_RESULT_CHAR_THRESHOLD || msg.images.isNotEmpty())) {
                projected.add(msg.copy(content = "[Folded ${msg.toolName}, ${msg.content.length} chars]", images = emptyList()))
            } else projected.add(msg)
        }
        val tokensAfter = estimateConversationTokens(systemPrompt, projected, protocol)
        if (onlyIfSmaller && tokensAfter >= tokensBefore) return CompactionOutcome(false, tokensBefore, tokensBefore, summary)
        messages.clear()
        messages.addAll(projected)
        return CompactionOutcome(true, tokensBefore, tokensAfter, summary)
    }

    fun evaluateToolApproval(
        toolName: String,
        args: JsonObject,
        permissionPolicy: String,
        sessionAllowedTools: Set<String>,
    ): ToolApprovalRequirement? {
        val policy = permissionPolicy.trim().lowercase(Locale.US).ifEmpty { "auto" }
        if (policy == "full" || policy == "bypass") return null
        val cmd = if (toolName == "exec_shell" || toolName == "termux_exec") args["command"].strOrNull().orEmpty() else ""
        val isShizukuShell = toolName == "exec_shell" &&
            args["engine"].strOrNull()?.trim()?.lowercase(Locale.US) == EmbeddedPosixShell.ENGINE_SHIZUKU_SHELL
        val mutatingShizuku = isShizukuShell && cmd.isNotBlank() && runCatching {
            !EmbeddedPosixShell.isReadOnlyShizukuTokens(EmbeddedPosixShell.tokenizeAllowlistedShizukuCommand(cmd))
        }.getOrDefault(false)
        if (cmd.isNotBlank() && (HIGH_RISK_SHELL_RE.containsMatchIn(cmd) || mutatingShizuku)) {
            return ToolApprovalRequirement("HIGH_RISK_SHELL_APPROVAL", "high", "高危终端命令需手动确认：${cmd.trim().take(140)}")
        }
        if (toolName in sessionAllowedTools) return null
        if (policy == "strict" && toolName in STRICT_APPROVAL_TOOLS) {
            val detail = when {
                cmd.isNotBlank() -> cmd.trim().take(120)
                args["package_name"].strOrNull() != null -> args["package_name"].strOrNull().orEmpty()
                args["actions"].arrOrNull() != null -> args["actions"].arrOrNull()?.joinToString(", ") { it.strOrNull().orEmpty() }.orEmpty().take(120)
                else -> toolName
            }
            val risk = if (toolName == "phone_screen_act" || toolName == "exec_shell" || toolName == "termux_exec") "high" else "medium"
            return ToolApprovalRequirement("STRICT_MODE_APPROVAL", risk, "严格权限模式：确认执行 $toolName ($detail)")
        }
        return null
    }

    fun resolveThinkingBudget(effort: String?, protocol: PhoneDirectWireClient.WireProtocol, modelId: String): Int {
        val cleanEffort = effort?.trim()?.lowercase(Locale.US).orEmpty()
        if (cleanEffort.isEmpty() || cleanEffort == "none") return 0
        val lowerModel = modelId.lowercase(Locale.US)
        val supportsBudget = when (protocol) {
            PhoneDirectWireClient.WireProtocol.MESSAGES ->
                lowerModel.contains("claude-3-7") || lowerModel.contains("claude-3.7") ||
                    lowerModel.contains("claude-4") || lowerModel.contains("claude-5") ||
                    lowerModel.contains("sonnet-4") || lowerModel.contains("sonnet-5") ||
                    lowerModel.contains("opus-4") || lowerModel.contains("opus-5") ||
                    lowerModel.contains("haiku-4") || lowerModel.contains("haiku-5")
            PhoneDirectWireClient.WireProtocol.GEMINI ->
                lowerModel.contains("gemini-2.5") || lowerModel.contains("gemini-3") ||
                    lowerModel.contains("gemini-4") || lowerModel.contains("thinking")
            else -> false
        }
        if (!supportsBudget) return 0
        return when (cleanEffort) { "low" -> 2048; "medium" -> 4096; "xhigh" -> 16384; "high" -> 8192; else -> 0 }
    }

    fun toStoredTodos(todosJson: JsonArray): List<SecureConfigStore.StoredTodoItem> = buildList(todosJson.size) {
        for ((idx, item) in todosJson.withIndex()) {
            val obj = item.objOrNull() ?: continue
            val title = obj["title"].strOrNull()?.takeIf { it.isNotBlank() } ?: obj["content"].strOrNull()?.takeIf { it.isNotBlank() } ?: continue
            val id = obj["id"].strOrNull()?.takeIf { it.isNotBlank() } ?: "todo_${idx + 1}"
            val rawStatus = obj["status"].strOrNull()?.trim().orEmpty()
            val status = if (rawStatus == "completed" || rawStatus == "in_progress") rawStatus else "pending"
            add(SecureConfigStore.StoredTodoItem(id = id, title = title, status = status))
        }
    }

    fun toTodoJsonArray(todos: List<SecureConfigStore.StoredTodoItem>): JsonArray = buildJsonArray {
        for (t in todos) add(buildJsonObject { put("id", t.id); put("title", t.title); put("content", t.title); put("status", t.status) })
    }

    fun buildSystemPrompt(configStore: SecureConfigStore, startInstruction: String, harnessMode: String, permissionPolicy: String): String =
        buildString(1536) {
            appendLine("You are Osmat on the user's Android phone. Workspace files and a shell are available.")
            appendLine("phone_screen_observe returns screen evidence. phone_screen_act supports gestures and a fresh screenshot. Payment and credential screens require the owner.")
            appendLine("tool_search exposes installed tools including Termux, skills and PC delegation. context_checkpoint can inspect usage, recall messages or save your summary.")
            appendLine("Mode=$harnessMode, permissions=$permissionPolicy.")
            if (startInstruction.isNotBlank()) appendLine("\n[Owner Instruction]\n${startInstruction.trim()}")
            configStore.readUserMd().trim().takeIf { it.isNotEmpty() }?.let { appendLine("\n[USER.md]\n$it") }
            configStore.readMemoryMd().trim().takeIf { it.isNotEmpty() }?.let { appendLine("\n[MEMORY.md]\n$it") }
            val skillsSection = OnDeviceFileAndSkillTools.renderEnabledSkillsPrompt(configStore)
            if (skillsSection.isNotEmpty()) append(skillsSection)
        }

    suspend fun executeOnDeviceTool(
        deps: ToolRuntimeDeps,
        name: String,
        args: JsonObject,
        sessionId: String,
        onTodoUpdated: (JsonArray) -> Unit,
        onShellDelta: (stream: String, delta: String) -> Unit,
        onActiveProcess: ((Process?) -> Unit)?,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): Pair<Boolean, String> = when (name) {
        "list_files" -> OnDeviceFileAndSkillTools.executeListFiles(deps.posixShell.workspaceRoot, args)
        "read_file" -> OnDeviceFileAndSkillTools.executeReadFile(deps.posixShell.workspaceRoot, args)
        "write_file" -> OnDeviceFileAndSkillTools.executeWriteFile(deps.posixShell.workspaceRoot, args)
        "edit_file" -> OnDeviceFileAndSkillTools.executeEditFile(deps.posixShell.workspaceRoot, args)
        "delete_file" -> OnDeviceWebAndSearchTools.executeDeleteFile(deps.posixShell.workspaceRoot, args)
        "grep_search" -> OnDeviceWebAndSearchTools.executeGrepSearch(deps.posixShell.workspaceRoot, args)
        "web_fetch" -> OnDeviceWebAndSearchTools.executeWebFetch(args, isCancelled, onAbortableConnection)
        "web_search" -> OnDeviceWebAndSearchTools.executeWebSearch(args, isCancelled, onAbortableConnection)
        "skill_view" -> OnDeviceFileAndSkillTools.executeSkillView(deps.configStore, args)
        "android_notifications_read" -> OnDeviceFileAndSkillTools.executeReadNotifications(args)
        "phone_assist_read" -> OnDeviceFileAndSkillTools.executeReadAssistSnapshot()
        "exec_shell" -> {
            val cmd = args["command"].strOrNull().orEmpty()
            val engine = args["engine"].strOrNull() ?: EmbeddedPosixShell.ENGINE_POSIX
            val timeoutMs = args["timeout_ms"].longOrNull() ?: EmbeddedPosixShell.DEFAULT_TIMEOUT_MS
            val res = deps.posixShell.execute(cmd, sessionId, engine, timeoutMs, onShellDelta, onActiveProcess)
            res.ok to res.toJson().toString()
        }
        "termux_exec" -> {
            val cmd = args["command"].strOrNull().orEmpty()
            val workdir = args["workdir"].strOrNull()?.trim().orEmpty()
            val timeoutMs = args["timeout_ms"].longOrNull() ?: EmbeddedPosixShell.DEFAULT_TIMEOUT_MS
            val effectiveCmd = if (workdir.isNotEmpty() && !workdir.contains('\n') && !workdir.contains('\r')) "cd '${workdir.replace("'", "'\"'\"'")}' && $cmd" else cmd
            val res = deps.posixShell.execute(effectiveCmd, sessionId, EmbeddedPosixShell.ENGINE_EMBEDDED_TERMUX, timeoutMs, onShellDelta, onActiveProcess)
            res.ok to res.toJson().toString()
        }
        "phone_screen_launch" -> {
            val exec = deps.shizukuExecutor ?: return false to """{"ok":false,"code":"SHIZUKU_UNAVAILABLE","detail":"Screen executor unavailable."}"""
            val pkg = args["package_name"].strOrNull() ?: args["app"].strOrNull().orEmpty()
            val mode = args["display_mode"].strOrNull() ?: ShizukuStepExecutor.MODE_MAIN_SCREEN
            val res = exec.launchApp(pkg, mode, args["include_screenshot"].boolOrNull() == true)
            (res["ok"].boolOrNull() == true) to res.toString()
        }
        "phone_screen_observe" -> {
            val exec = deps.shizukuExecutor ?: return false to """{"ok":false,"code":"SHIZUKU_UNAVAILABLE","detail":"Screen executor unavailable."}"""
            val mode = args["display_mode"].strOrNull() ?: args["displayMode"].strOrNull()
            val res = exec.observeScreen(args["include_screenshot"].boolOrNull() == true, displayMode = mode)
            (res["ok"].boolOrNull() == true) to res.toString()
        }
        "phone_screen_act" -> {
            val exec = deps.shizukuExecutor ?: return false to """{"ok":false,"code":"SHIZUKU_UNAVAILABLE","detail":"Screen executor unavailable."}"""
            val actions = args["actions"].arrOrNull()?.mapNotNull { it.strOrNull() }.orEmpty()
            val res = exec.executeActions(actions, args["include_screenshot"].boolOrNull() == true)
            (res["ok"].boolOrNull() == true) to res.toString()
        }
        "android_media_control" -> {
            val ctrl = deps.nowPlayingController ?: return false to """{"ok":false,"error":"MEDIA_CONTROLLER_UNAVAILABLE"}"""
            val action = args["action"].strOrNull()?.trim()?.lowercase() ?: "status"
            if (action == "status" || action == "snapshot") true to ctrl.snapshotJson()
            else ctrl.dispatchTransportAction(action, args["seek_position_ms"].longOrNull()).let { it.contains("\"ok\":true") to it }
        }
        "memory_manage" -> {
            val res = deps.configStore.manageMemory(
                args["target"].strOrNull() ?: "memory",
                args["operation"].strOrNull() ?: "read",
                args["content"].strOrNull().orEmpty(),
                args["old_text"].strOrNull().orEmpty(),
            )
            val query = args["query"].strOrNull()?.trim().orEmpty()
            val data = res.toMutableMap()
            if (args["operation"].strOrNull() != "read") data.remove("content")
            else if (query.isNotEmpty()) {
                val hits = res["content"].strOrNull().orEmpty().lines().filter { it.contains(query, ignoreCase = true) }
                data["content"] = JsonPrimitive(hits.joinToString("\n"))
            }
            (res["ok"].boolOrNull() == true) to JsonObject(data).toString()
        }
        "todo_write" -> {
            val rawTodos = args["todos"].arrOrNull() ?: JsonArray(emptyList())
            val sanitized = buildJsonArray {
                rawTodos.forEachIndexed { idx, item ->
                    val obj = item.objOrNull() ?: return@forEachIndexed
                    val id = obj["id"].strOrNull()?.takeIf { it.isNotBlank() } ?: "todo_${idx + 1}"
                    val text = obj["title"].strOrNull()?.takeIf { it.isNotBlank() } ?: obj["content"].strOrNull()?.takeIf { it.isNotBlank() } ?: return@forEachIndexed
                    val rawSt = obj["status"].strOrNull()?.trim().orEmpty()
                    val status = if (rawSt == "completed" || rawSt == "in_progress") rawSt else "pending"
                    add(buildJsonObject { put("id", id); put("title", text); put("content", text); put("status", status) })
                }
            }
            onTodoUpdated(sanitized)
            true to buildJsonObject { put("ok", true); put("count", sanitized.size); put("todos", sanitized) }.toString()
        }
        "magpie_mcp" -> {
            val client = deps.magpieClient
            val cfg = deps.configStore.getMagpiePluginConfig()
            val server = args["server"].strOrNull()?.trim().orEmpty()
            val action = args["action"].strOrNull()?.trim().orEmpty().ifEmpty { "call_tool" }
            if (client == null || !cfg.enabled || server !in cfg.enabledMcpServers) {
                false to buildJsonObject { put("ok", false); put("error", "magpie_mcp_server_not_enabled:$server") }.toString()
            } else if (action == "list_tools") {
                client.listMcpTools(server).let { it.ok to it.bodyJson.take(12_000) }
            } else {
                client.callMcpTool(server, args["tool"].strOrNull()?.trim().orEmpty(), args["arguments"] ?: buildJsonObject {}).let { it.ok to it.bodyJson.take(16_000) }
            }
        }
        "dovet_deliver" -> {
            val client = deps.dovetClient ?: return false to """{"ok":false,"code":"DOVET_PLUGIN_DISABLED","error":"Dovet plugin is unavailable."}"""
            val res = client.deliver(
                workspaceRoot = deps.posixShell.workspaceRoot,
                relPath = args["path"].strOrNull(),
                text = args["text"].strOrNull(),
                summary = args["summary"].strOrNull(),
                room = args["room"].strOrNull(),
                senderNameOverride = args["senderName"].strOrNull(),
                allowSidecar = args["allowSidecar"].boolOrNull() == true,
            )
            res.ok to res.bodyJson.take(12_000)
        }
        "dovet_inbox", "dovet_list_inbox" -> {
            val client = deps.dovetClient ?: return false to """{"ok":false,"code":"DOVET_PLUGIN_DISABLED","error":"Dovet plugin is unavailable."}"""
            client.listMessages(room = args["room"].strOrNull(), limit = args["limit"].intOrNull() ?: 20, includeRooms = true).let { it.ok to it.bodyJson.take(16_000) }
        }
        "dovet_pull", "dovet_pull_file" -> {
            val client = deps.dovetClient ?: return false to """{"ok":false,"code":"DOVET_PLUGIN_DISABLED","error":"Dovet plugin is unavailable."}"""
            val messageId = args["messageId"].intOrNull() ?: args["messageId"].strOrNull()?.toIntOrNull() ?: -1
            val dest = args["targetPath"].strOrNull() ?: args["destPath"].strOrNull()
            client.pullFile(workspaceRoot = deps.posixShell.workspaceRoot, messageId = messageId, room = args["room"].strOrNull(), destPath = dest).let { it.ok to it.bodyJson.take(12_000) }
        }
        "dovet_rooms" -> {
            val client = deps.dovetClient ?: return false to """{"ok":false,"code":"DOVET_PLUGIN_DISABLED","error":"Dovet plugin is unavailable."}"""
            client.listRooms().let { it.ok to it.bodyJson.take(12_000) }
        }
        "pc_list_devices", "pc_control" -> {
            deps.crossDeviceBridge?.executePcTool(name, args)
                ?: (false to """{"ok":false,"code":"CROSS_DEVICE_UNAVAILABLE","error":"Cross-device PC control bridge unavailable."}""")
        }
        else -> false to buildJsonObject { put("ok", false); put("error", "unknown_tool:$name") }.toString()
    }

    fun buildToolSpecs(
        enabledMagpieMcpServers: List<String> = emptyList(),
        dovetEnabled: Boolean = false,
    ): List<PhoneDirectWireClient.AgentToolSpec> {
        val base = mutableListOf(
            toolSpec("tool_search", "Activate installed tools by keywords, select:name1,name2, or * for all.",
                mapOf("query" to ("string" to "Tool name, capability keywords, select:name1,name2, or *")), listOf("query")),
            toolSpec("context_checkpoint", "Inspect context and cache, recall original messages, or compact after this batch.",
                mapOf("action" to ("string" to "inspect | recall | fold_outputs | handoff_phase"),
                    "query" to ("string" to "Keyword for recall"), "summary" to ("string" to "Facts to keep when compacting"),
                    "goal" to ("string" to "Current goal"), "nextSteps" to ("array" to "Next steps"),
                    "keepRecentTurns" to ("integer" to "Recent turns to keep in full (1-20)")), listOf("action")),
            toolSpec("list_files", "List files and directories inside Osmat's confined Android workspace.",
                mapOf("path" to ("string" to "Optional relative subdirectory"), "recursive" to ("boolean" to "Walk subdirectories recursively"), "limit" to ("integer" to "Max entries (default 120, max 300)")), emptyList()),
            toolSpec("read_file", "Read a UTF-8 text file inside the workspace with 1-based line numbers.",
                mapOf("path" to ("string" to "Relative file path"), "startLine" to ("integer" to "1-based start line"), "maxLines" to ("integer" to "Max lines to read (default 250)")), listOf("path")),
            toolSpec("write_file", "Atomically write or create a UTF-8 text file inside the workspace.",
                mapOf("path" to ("string" to "Relative file path"), "content" to ("string" to "Full UTF-8 file content")), listOf("path", "content")),
            toolSpec("edit_file", "Replace an exact substring inside a workspace text file while preserving line endings.",
                mapOf("path" to ("string" to "Relative file path"), "oldText" to ("string" to "Exact existing text to replace"), "newText" to ("string" to "Replacement text"), "replaceAll" to ("boolean" to "Replace all matches if true")), listOf("path", "oldText", "newText")),
            toolSpec("delete_file", "Delete a single file inside the confined Android workspace.",
                mapOf("path" to ("string" to "Relative file path to delete")), listOf("path")),
            toolSpec("grep_search", "Search non-binary workspace text files by regex or substring and return matching file:line hits.",
                mapOf("pattern" to ("string" to "Regex or literal substring"), "path" to ("string" to "Optional relative subdirectory"), "caseSensitive" to ("boolean" to "Case-sensitive search (default false)"), "maxResults" to ("integer" to "Max hits (default 40, max 80)")), listOf("pattern")),
            toolSpec("web_fetch", "Fetch a public HTTP/HTTPS webpage or text document (SSRF-guarded, HTML stripped to clean text).",
                mapOf("url" to ("string" to "Public http/https URL"), "maxChars" to ("integer" to "Max returned characters (default 12000, max 32000)")), listOf("url")),
            toolSpec("web_search", "Search the public web and return concise title/url/snippet results.",
                mapOf("query" to ("string" to "Search query"), "maxResults" to ("integer" to "Max results (default 6, max 10)")), listOf("query")),
            toolSpec("skill_view", "List installed on-device skills or load the full markdown instructions of a specific skill.",
                mapOf("id" to ("string" to "Optional skill id or name; omit to list all skills")), emptyList()),
            toolSpec("android_notifications_read", "Read recent local-only Android notifications captured by Tier 0 TwinNotificationListener (sensitive payment alerts redacted).",
                mapOf("limit" to ("integer" to "Max notifications (default 20, max 50)"), "packageName" to ("string" to "Optional package filter")), emptyList()),
            toolSpec("phone_assist_read", "Read the latest Tier 1 AssistStructure foreground text snapshot without requiring Shizuku (CashierHardFence guarded).", emptyMap(), emptyList()),
            toolSpec("exec_shell", "Execute a command in the built-in Android POSIX shell (`engine='posix'`) or allowlisted `uid=2000` Shizuku shell (`engine='shizuku-shell'`).",
                mapOf("command" to ("string" to "Command to execute"), "engine" to ("string" to "posix (default) or shizuku-shell"), "timeout_ms" to ("integer" to "Timeout in ms (default 20000, max 180000)")), listOf("command")),
            toolSpec("termux_exec", "Execute a bash command inside Osmat's built-in Termux distribution (`\$PREFIX/bin/bash` with git, curl, ssh, apt/pkg).",
                mapOf("command" to ("string" to "Bash command string"), "workdir" to ("string" to "Optional working directory inside app workspace"), "timeout_ms" to ("integer" to "Timeout in ms (default 20000, max 180000)")), listOf("command")),
            toolSpec("phone_screen_launch", "Launch an Android app by package name or label via Shizuku.",
                mapOf("package_name" to ("string" to "Package name or app label"), "display_mode" to ("string" to "main_screen (default) or virtual_display"), "include_screenshot" to ("boolean" to "Include JPEG screenshot")), listOf("package_name")),
            toolSpec("phone_screen_observe", "Observe foreground Android UI elements (#1..#60) and CashierHardFence status.",
                mapOf("include_screenshot" to ("boolean" to "Include deduplicated JPEG screenshot"), "display_mode" to ("string" to "Optional: main_screen or virtual_display (defaults to active display)")), emptyList()),
            toolSpec("phone_screen_act", "Execute UI actions (`tap #id`, `tap \"text\"`, `tap x y`, `swipe x1 y1 x2 y2`, `scroll down|up|left|right`, `type \"...\"`, `key back|home|enter|recent`, `wait ms`).",
                mapOf("actions" to ("array" to "Ordered list of action strings"), "include_screenshot" to ("boolean" to "Capture screenshot after batch")), listOf("actions")),
            toolSpec("android_media_control", "Read active Android media playback status or dispatch transport controls (`status`, `play`, `pause`, `next`, `previous`, `seek`).",
                mapOf("action" to ("string" to "status | play | pause | next | previous | seek"), "seek_position_ms" to ("integer" to "Seek target in ms when action=seek")), listOf("action")),
            toolSpec("memory_manage", "Read or update persistent on-device MEMORY.md (<=2200 chars) or USER.md (<=1375 chars).",
                mapOf("target" to ("string" to "memory or user"), "operation" to ("string" to "read | append | replace | write | clear"), "content" to ("string" to "New or replacement markdown text"), "old_text" to ("string" to "Target substring when operation=replace"), "query" to ("string" to "Optional keyword for read")), listOf("target", "operation")),
            toolSpec("todo_write", "Publish or update the structured multi-step task checklist.",
                mapOf("todos" to ("array" to "List of {id, title, content, status} items")), listOf("todos")),
        )
        if (enabledMagpieMcpServers.isNotEmpty()) {
            base.add(toolSpec("magpie_mcp", "Invoke an enabled read-only Magpie cloud MCP server (${enabledMagpieMcpServers.joinToString(", ")}). Use action=list_tools or action=call_tool.",
                mapOf("server" to ("string" to "Enabled server: ${enabledMagpieMcpServers.joinToString(" | ")}"), "action" to ("string" to "list_tools or call_tool (default call_tool)"), "tool" to ("string" to "MCP tool name for call_tool"), "arguments" to ("object" to "JSON arguments object for call_tool")), listOf("server")))
        }
        if (dovetEnabled) {
            base.add(toolSpec("dovet_deliver", "Deliver ONLY the final user-ready artifact file (<=256 MB) and/or concise text to Dovet (default room \"osmat\"). NEVER send checksums/sidecars unless explicitly asked.",
                mapOf("path" to ("string" to "Optional relative workspace path"), "text" to ("string" to "Optional concise text"), "summary" to ("string" to "Optional short badge summary (<=30 chars)"), "room" to ("string" to "Optional Dovet room slug"), "senderName" to ("string" to "Optional sender display name"), "allowSidecar" to ("boolean" to "Set true ONLY if user explicitly asked")), emptyList()))
            base.add(toolSpec("dovet_inbox", "List recent messages and files in a Dovet channel (default \"osmat\").",
                mapOf("room" to ("string" to "Optional Dovet room slug"), "limit" to ("integer" to "Max items (default 20, max 50)")), emptyList()))
            base.add(toolSpec("dovet_pull", "Download a file message from Dovet into workspace (.dovet-inbox/<filename>).",
                mapOf("messageId" to ("integer" to "Dovet message ID from dovet_inbox"), "room" to ("string" to "Optional Dovet room slug"), "targetPath" to ("string" to "Optional relative workspace save path")), listOf("messageId")))
            base.add(toolSpec("dovet_rooms", "List active Dovet rooms and channels (device_pair, osmat, custom meeting rooms).", emptyMap(), emptyList()))
        }
        return base
    }

    private fun toolSpec(name: String, desc: String, props: Map<String, Pair<String, String>>, required: List<String>) =
        PhoneDirectWireClient.AgentToolSpec(
            name = name,
            description = desc,
            inputSchema = buildJsonObject {
                put("type", "object")
                put("properties", buildJsonObject {
                    for ((k, pair) in props) {
                        put(k, buildJsonObject {
                            put("type", pair.first); put("description", pair.second)
                            if (pair.first == "array") put("items", buildJsonObject { put("type", if (k == "todos") "object" else "string") })
                        })
                    }
                })
                if (required.isNotEmpty()) put("required", JsonArray(required.map(::JsonPrimitive)))
            },
        )
}
