package dev.tanner.osmat.keepalive

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.MalformedURLException
import java.net.URI
import java.net.URLEncoder
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

/**
 * Multi-protocol payload builders (Anthropic Messages, OpenAI Responses, OpenAI Chat Completions,
 * Native Google Gemini v1beta), multimodal image encoding, Gemini schema sanitization,
 * and pre-first-delta retry/backoff helpers for [PhoneDirectWireClient].
 *
 * Author: Tanner
 */
internal object PhoneWireGeminiAndPayloads {

    val RETRYABLE_STATUS_CODES: Set<Int> = setOf(429, 502, 503, 504, 529)
    const val MAX_RETRIES: Int = 2
    val RETRY_DELAYS_MS: LongArray = longArrayOf(600L, 1500L)

    private val CLEAN_BASE_V1BETA_REGEX = Regex("/v1beta$", RegexOption.IGNORE_CASE)
    private val GEMINI_NAME_PREFIX = Regex("^(?:(?:google|gemini)/)?(?:models/)?", RegexOption.IGNORE_CASE)
    private val CLEAN_BASE_V1_REGEX = Regex("/v1(?:/(?:models|chat/completions|responses|messages))?$", RegexOption.IGNORE_CASE)
    private val ANTHROPIC_THINKING_MODEL_REGEX = Regex("claude-(?:3[.-]7|[45]|opus-[45]|sonnet-[45]|haiku-[45])", RegexOption.IGNORE_CASE)
    private val GEMINI_MODEL_REGEX = Regex("(?:^|/)gemini-", RegexOption.IGNORE_CASE)
    private val OPENAI_REASONING_MODEL_REGEX = Regex("^(?:o1|o3|o4|gpt-5|deepseek-r1|qwq)", RegexOption.IGNORE_CASE)

    fun resolveCleanBase(rawBaseUrl: String): String = rawBaseUrl.trim()
        .trimEnd('/')
        .replace(CLEAN_BASE_V1BETA_REGEX, "")
        .replace(CLEAN_BASE_V1_REGEX, "")
        .trimEnd('/')

    fun stripProviderPrefix(modelId: String): String {
        val idx = modelId.indexOf('/')
        return if (idx == -1) modelId.trim() else modelId.substring(idx + 1).trim()
    }

    fun resolveTargetUrl(
        validatedBaseUrl: String,
        protocol: PhoneDirectWireClient.WireProtocol,
        modelId: String,
    ): String {
        val trimmedBase = validatedBaseUrl.trimEnd('/')
        if (protocol == PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS && trimmedBase.endsWith("/openai", ignoreCase = true)) {
            return "$trimmedBase/chat/completions"
        }
        if (protocol != PhoneDirectWireClient.WireProtocol.GEMINI) return trimmedBase + protocol.endpointPath
        // Keep gateway routes intact, including the first path segment.
        val name = modelId.trim().replaceFirst(GEMINI_NAME_PREFIX, "")
        val encodedModel = URLEncoder.encode(name, "UTF-8").replace("+", "%20")
        return "$trimmedBase/v1beta/models/$encodedModel:streamGenerateContent?alt=sse"
    }

    fun parseRetryAfterMs(headerVal: String?, fallbackMs: Long): Long {
        val trimmed = headerVal?.trim().orEmpty()
        if (trimmed.isEmpty()) return fallbackMs
        val secs = trimmed.toDoubleOrNull()
        if (secs != null && secs.isFinite() && secs >= 0.0) {
            return (secs * 1000.0).toLong().coerceIn(100L, 5_000L)
        }
        val parsedMs = runCatching {
            ZonedDateTime.parse(trimmed, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()
        }.getOrNull()
        return if (parsedMs != null) (parsedMs - System.currentTimeMillis()).coerceIn(100L, 5_000L) else fallbackMs
    }

    fun isRetryableTransportError(err: Throwable): Boolean =
        err !is CancellationException &&
            err !is MalformedURLException &&
            err !is IllegalArgumentException &&
            err !is SecurityException &&
            err is IOException

    fun sleepCancellable(delayMs: Long, isCancelled: (() -> Boolean)?): Boolean {
        var remaining = delayMs
        while (remaining > 0L) {
            if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) return false
            val step = minOf(remaining, 50L)
            try {
                Thread.sleep(step)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return false
            }
            remaining -= step
        }
        return isCancelled?.invoke() != true && !Thread.currentThread().isInterrupted
    }

    fun buildPayload(request: PhoneDirectWireClient.AgentWireRequest): String = when (request.protocol) {
        PhoneDirectWireClient.WireProtocol.MESSAGES -> buildAnthropicPayload(request)
        PhoneDirectWireClient.WireProtocol.RESPONSES -> buildResponsesPayload(request)
        PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS -> buildChatCompletionsPayload(request)
        PhoneDirectWireClient.WireProtocol.GEMINI -> buildGeminiPayload(request)
    }

    private fun resolveAnthropicThinkingBudget(req: PhoneDirectWireClient.AgentWireRequest): Int {
        if (req.thinkingBudgetTokens > 0) return req.thinkingBudgetTokens.coerceAtLeast(1024)
        val eff = req.reasoningEffort?.trim()?.lowercase().orEmpty()
        if (eff.isEmpty() || eff == "none" || !ANTHROPIC_THINKING_MODEL_REGEX.containsMatchIn(req.modelId)) return 0
        return when (eff) {
            "low" -> 2048
            "medium" -> 4096
            "xhigh" -> 16384
            else -> 8192
        }
    }

    private fun openAiEffort(req: PhoneDirectWireClient.AgentWireRequest): String? {
        val model = stripProviderPrefix(req.modelId).lowercase()
        val eff = req.reasoningEffort?.trim()?.lowercase()
        when (eff) { "minimal", "max", "ultra", "persistent" -> return eff }
        if (req.thinkingBudgetTokens <= 0 && !OPENAI_REASONING_MODEL_REGEX.containsMatchIn(model)) return null
        return when (eff) {
            "none" -> if (model.startsWith("o")) null else eff
            "xhigh" -> if (model.startsWith("o")) "high" else eff
            "low", "medium", "high" -> eff
            else -> null
        }
    }

    internal fun supportsOpenAiReasoningContent(modelId: String, baseUrl: String): Boolean {
        if (GEMINI_MODEL_REGEX.containsMatchIn(modelId.trim())) return false
        val raw = baseUrl.trim()
        if (raw.isEmpty()) return true
        val uri = runCatching { URI.create(raw) }.getOrNull()
        val host = uri?.host?.lowercase().orEmpty()
        if (host == "api.openai.com" ||
            host == "generativelanguage.googleapis.com" ||
            host == "openai.azure.com" ||
            host.endsWith(".openai.azure.com")
        ) return false
        val path = (uri?.path ?: raw.substringBefore('?').substringBefore('#')).trimEnd('/').lowercase()
        return !path.endsWith("/openai")
    }

    private fun toAnthropicImageBlock(img: PhoneDirectWireClient.WireImageAttachment): JsonObject = buildJsonObject {
        put("type", "image")
        put("source", buildJsonObject { put("type", "base64"); put("media_type", img.mediaType); put("data", img.dataBase64) })
    }

    private class AnthropicTurn(val role: String, var textOnly: String?, val blocks: MutableList<JsonObject>)

    private fun buildAnthropicPayload(req: PhoneDirectWireClient.AgentWireRequest): String {
        val budgetTokens = resolveAnthropicThinkingBudget(req)
        val safeMaxTokens = if (budgetTokens > 0) maxOf(req.maxOutputTokens, budgetTokens + 4096) else req.maxOutputTokens

        val turns = ArrayList<AnthropicTurn>(req.messages.size)
        fun pushTextOrBlocks(role: String, text: String?, blocks: List<JsonObject>?) {
            if (blocks != null && blocks.isEmpty()) return
            if (role == "assistant" && blocks == null && text.isNullOrEmpty()) return
            val prev = turns.lastOrNull()
            if (prev == null || prev.role != role) {
                turns.add(if (blocks != null) AnthropicTurn(role, null, blocks.toMutableList()) else AnthropicTurn(role, text.orEmpty(), mutableListOf()))
                return
            }
            if (prev.textOnly != null) {
                prev.textOnly.orEmpty().takeIf { it.isNotEmpty() }?.let { prev.blocks.add(buildJsonObject { put("type", "text"); put("text", it) }) }
                prev.textOnly = null
            }
            if (blocks != null) prev.blocks.addAll(blocks)
            else if (!text.isNullOrEmpty()) prev.blocks.add(buildJsonObject { put("type", "text"); put("text", text) })
        }

        var i = 0
        while (i < req.messages.size) {
            when (val msg = req.messages[i]) {
                is PhoneDirectWireClient.AgentMessage.User -> {
                    if (msg.images.isNotEmpty()) {
                        val blocks = ArrayList<JsonObject>(msg.images.size + 1)
                        if (msg.content.isNotEmpty()) blocks.add(buildJsonObject { put("type", "text"); put("text", msg.content) })
                        msg.images.forEach { blocks.add(toAnthropicImageBlock(it)) }
                        pushTextOrBlocks("user", null, blocks)
                    } else if (msg.content.isNotEmpty() || turns.isEmpty()) {
                        pushTextOrBlocks("user", msg.content, null)
                    }
                    i++
                }
                is PhoneDirectWireClient.AgentMessage.Assistant -> {
                    val validThinking = msg.thinkingBlocks.filter { it.redactedData.isNotEmpty() || (it.thinking.isNotEmpty() && it.signature.isNotEmpty()) }
                    if (msg.toolCalls.isNotEmpty() || validThinking.isNotEmpty()) {
                        val blocks = ArrayList<JsonObject>(validThinking.size + msg.toolCalls.size + 1)
                        for (tb in validThinking) {
                            if (tb.redactedData.isNotEmpty()) {
                                blocks.add(buildJsonObject { put("type", "redacted_thinking"); put("data", tb.redactedData) })
                            } else {
                                blocks.add(buildJsonObject { put("type", "thinking"); put("thinking", tb.thinking); put("signature", tb.signature) })
                            }
                        }
                        if (msg.content.isNotEmpty()) blocks.add(buildJsonObject { put("type", "text"); put("text", msg.content) })
                        for (tc in msg.toolCalls) {
                            blocks.add(buildJsonObject {
                                put("type", "tool_use"); put("id", tc.id); put("name", tc.name)
                                put("input", if (tc.parseError != null) buildJsonObject {} else tc.arguments)
                            })
                        }
                        pushTextOrBlocks("assistant", null, blocks)
                    } else if (msg.content.isNotEmpty()) {
                        pushTextOrBlocks("assistant", msg.content, null)
                    }
                    i++
                }
                is PhoneDirectWireClient.AgentMessage.ToolResult -> {
                    val resultBlocks = ArrayList<JsonObject>(4)
                    while (i < req.messages.size && req.messages[i] is PhoneDirectWireClient.AgentMessage.ToolResult) {
                        val tr = req.messages[i++] as PhoneDirectWireClient.AgentMessage.ToolResult
                        resultBlocks.add(buildJsonObject {
                            put("type", "tool_result"); put("tool_use_id", tr.toolCallId)
                            if (tr.images.isNotEmpty()) {
                                put("content", buildJsonArray {
                                    if (tr.content.isNotEmpty()) add(buildJsonObject { put("type", "text"); put("text", tr.content) })
                                    tr.images.forEach { add(toAnthropicImageBlock(it)) }
                                })
                            } else {
                                put("content", tr.content)
                            }
                            if (tr.isError) put("is_error", true)
                        })
                    }
                    pushTextOrBlocks("user", null, resultBlocks)
                }
            }
        }

        turns.lastOrNull()?.takeIf { it.role == "user" }?.let { tail ->
            tail.textOnly?.let { text ->
                tail.blocks.add(buildJsonObject { put("type", "text"); put("text", text) })
                tail.textOnly = null
            }
            val last = tail.blocks.lastOrNull() ?: return@let
            tail.blocks[tail.blocks.lastIndex] = JsonObject(last + ("cache_control" to buildJsonObject { put("type", "ephemeral") }))
        }
        return buildJsonObject {
            put("model", req.modelId)
            put("max_tokens", safeMaxTokens)
            put("stream", true)
            if (budgetTokens > 0) put("thinking", buildJsonObject { put("type", "enabled"); put("budget_tokens", budgetTokens) })
            if (req.systemPrompt.isNotBlank()) {
                put("system", buildJsonArray {
                    add(buildJsonObject {
                        put("type", "text"); put("text", req.systemPrompt)
                        put("cache_control", buildJsonObject { put("type", "ephemeral") })
                    })
                })
            }
            if (req.tools.isNotEmpty()) {
                put("tools", buildJsonArray {
                    req.tools.forEachIndexed { idx, t ->
                        add(buildJsonObject {
                            put("name", t.name); put("description", t.description); put("input_schema", t.inputSchema)
                            if (idx == req.tools.lastIndex) put("cache_control", buildJsonObject { put("type", "ephemeral") })
                        })
                    }
                })
            }
            put("messages", buildJsonArray {
                for (turn in turns) {
                    add(buildJsonObject {
                        put("role", turn.role)
                        if (turn.textOnly != null) put("content", turn.textOnly.orEmpty())
                        else put("content", JsonArray(turn.blocks))
                    })
                }
            })
        }.toString()
    }

    private fun buildResponsesPayload(req: PhoneDirectWireClient.AgentWireRequest): String {
        val effort = openAiEffort(req)
        val firstUser = req.messages.singleOrNull() as? PhoneDirectWireClient.AgentMessage.User
        return buildJsonObject {
            put("model", req.modelId)
            put("stream", true)
            if (!req.sessionId.isNullOrBlank() && Regex("(^|/)(gpt-|codex|o[134](-|$))", RegexOption.IGNORE_CASE).containsMatchIn(req.modelId)) {
                put("prompt_cache_key", req.sessionId)
            }
            if (req.systemPrompt.isNotBlank()) put("instructions", req.systemPrompt)
            if (effort != null) put("reasoning", buildJsonObject {
                put("effort", effort)
                if (effort != "none") put("summary", "auto")
            })
            if (req.maxOutputTokens > 0) put("max_output_tokens", req.maxOutputTokens)
            if (req.tools.isNotEmpty()) {
                put("tools", buildJsonArray {
                    req.tools.forEach { t ->
                        add(buildJsonObject { put("type", "function"); put("name", t.name); put("description", t.description); put("parameters", t.inputSchema) })
                    }
                })
            }
            if (firstUser != null && firstUser.images.isEmpty() && req.tools.isEmpty()) {
                put("input", firstUser.content)
            } else {
                put("input", buildJsonArray {
                    var i = 0
                    while (i < req.messages.size) {
                        when (val msg = req.messages[i]) {
                            is PhoneDirectWireClient.AgentMessage.User -> {
                                if (msg.images.isNotEmpty()) {
                                    add(buildJsonObject {
                                        put("role", "user")
                                        put("content", buildJsonArray {
                                            if (msg.content.isNotEmpty()) add(buildJsonObject { put("type", "input_text"); put("text", msg.content) })
                                            msg.images.forEach { img ->
                                                add(buildJsonObject { put("type", "input_image"); put("image_url", "data:${img.mediaType};base64,${img.dataBase64}") })
                                            }
                                        })
                                    })
                                } else {
                                    add(buildJsonObject { put("role", "user"); put("content", msg.content) })
                                }
                                i++
                            }
                            is PhoneDirectWireClient.AgentMessage.Assistant -> {
                                if (msg.content.isNotEmpty()) add(buildJsonObject { put("role", "assistant"); put("content", msg.content) })
                                msg.toolCalls.forEach { tc ->
                                    add(buildJsonObject {
                                        put("type", "function_call"); put("call_id", tc.id); put("name", tc.name)
                                        put("arguments", if (tc.parseError != null) "{}" else tc.argumentsJson)
                                    })
                                }
                                i++
                            }
                            is PhoneDirectWireClient.AgentMessage.ToolResult -> {
                                val deferredVisualParts = ArrayList<JsonObject>()
                                while (i < req.messages.size && req.messages[i] is PhoneDirectWireClient.AgentMessage.ToolResult) {
                                    val tr = req.messages[i++] as PhoneDirectWireClient.AgentMessage.ToolResult
                                    add(buildJsonObject { put("type", "function_call_output"); put("call_id", tr.toolCallId); put("output", tr.content) })
                                    if (tr.images.isNotEmpty()) {
                                        val label = tr.toolName.ifBlank { "tool" }
                                        deferredVisualParts.add(buildJsonObject { put("type", "input_text"); put("text", "[Visual output from tool $label]") })
                                        tr.images.forEach { img ->
                                            deferredVisualParts.add(buildJsonObject { put("type", "input_image"); put("image_url", "data:${img.mediaType};base64,${img.dataBase64}") })
                                        }
                                    }
                                }
                                if (deferredVisualParts.isNotEmpty()) {
                                    add(buildJsonObject {
                                        put("role", "user")
                                        put("content", JsonArray(deferredVisualParts))
                                    })
                                }
                            }
                        }
                    }
                })
            }
        }.toString()
    }

    private fun buildChatCompletionsPayload(req: PhoneDirectWireClient.AgentWireRequest): String {
        val effort = openAiEffort(req)
        val allowReasoningContent = supportsOpenAiReasoningContent(req.modelId, req.baseUrl)
        val isReasoningModel = OPENAI_REASONING_MODEL_REGEX.containsMatchIn(stripProviderPrefix(req.modelId))
        return buildJsonObject {
            put("model", req.modelId)
            put("stream", true)
            put("stream_options", buildJsonObject { put("include_usage", true) })
            if (effort != null) put("reasoning_effort", effort)
            if (req.maxOutputTokens > 0) {
                put(if (isReasoningModel) "max_completion_tokens" else "max_tokens", req.maxOutputTokens)
            }
            if (req.tools.isNotEmpty()) {
                put("tools", buildJsonArray {
                    req.tools.forEach { t ->
                        add(buildJsonObject {
                            put("type", "function")
                            put("function", buildJsonObject { put("name", t.name); put("description", t.description); put("parameters", t.inputSchema) })
                        })
                    }
                })
            }
            put("messages", buildJsonArray {
                if (req.systemPrompt.isNotBlank()) add(buildJsonObject { put("role", "system"); put("content", req.systemPrompt) })
                var i = 0
                while (i < req.messages.size) {
                    when (val msg = req.messages[i]) {
                        is PhoneDirectWireClient.AgentMessage.User -> {
                            if (msg.images.isNotEmpty()) {
                                add(buildJsonObject {
                                    put("role", "user")
                                    put("content", buildJsonArray {
                                        if (msg.content.isNotEmpty()) add(buildJsonObject { put("type", "text"); put("text", msg.content) })
                                        msg.images.forEach { img ->
                                            add(buildJsonObject {
                                                put("type", "image_url")
                                                put("image_url", buildJsonObject { put("url", "data:${img.mediaType};base64,${img.dataBase64}") })
                                            })
                                        }
                                    })
                                })
                            } else {
                                add(buildJsonObject { put("role", "user"); put("content", msg.content) })
                            }
                            i++
                        }
                        is PhoneDirectWireClient.AgentMessage.Assistant -> {
                            add(buildJsonObject {
                                put("role", "assistant")
                                if (msg.toolCalls.isNotEmpty()) {
                                    if (msg.content.isEmpty()) put("content", JsonNull) else put("content", msg.content)
                                    val reasoning = msg.reasoningContent.ifEmpty {
                                        msg.thinkingBlocks.mapNotNull { it.thinking.takeIf(String::isNotEmpty) }.joinToString("")
                                    }
                                    if (allowReasoningContent && reasoning.isNotEmpty()) put("reasoning_content", reasoning)
                                    put("tool_calls", buildJsonArray {
                                        msg.toolCalls.forEach { tc ->
                                            add(buildJsonObject {
                                                put("id", tc.id); put("type", "function")
                                                put("function", buildJsonObject {
                                                    put("name", tc.name); put("arguments", if (tc.parseError != null) "{}" else tc.argumentsJson)
                                                })
                                            })
                                        }
                                    })
                                } else {
                                    put("content", msg.content)
                                }
                            })
                            i++
                        }
                        is PhoneDirectWireClient.AgentMessage.ToolResult -> {
                            val visualAttachments = ArrayList<Pair<String, PhoneDirectWireClient.WireImageAttachment>>()
                            while (i < req.messages.size && req.messages[i] is PhoneDirectWireClient.AgentMessage.ToolResult) {
                                val tr = req.messages[i++] as PhoneDirectWireClient.AgentMessage.ToolResult
                                add(buildJsonObject { put("role", "tool"); put("tool_call_id", tr.toolCallId); put("content", tr.content) })
                                val label = tr.toolName.ifBlank { "tool" }
                                tr.images.forEach { img -> visualAttachments.add(label to img) }
                            }
                            if (visualAttachments.isNotEmpty()) {
                                val toolLabels = visualAttachments.map { it.first }.distinct().joinToString(", ")
                                add(buildJsonObject {
                                    put("role", "user")
                                    put("content", buildJsonArray {
                                        add(buildJsonObject { put("type", "text"); put("text", "[Visual output from tool $toolLabels]") })
                                        visualAttachments.forEach { (_, img) ->
                                            add(buildJsonObject {
                                                put("type", "image_url")
                                                put("image_url", buildJsonObject { put("url", "data:${img.mediaType};base64,${img.dataBase64}") })
                                            })
                                        }
                                    })
                                })
                            }
                        }
                    }
                }
            })
        }.toString()
    }

    internal fun sanitizeSchemaForGemini(element: JsonElement): JsonElement = when (element) {
        is JsonArray -> JsonArray(element.map(::sanitizeSchemaForGemini))
        is JsonObject -> {
            val cleaned = LinkedHashMap<String, JsonElement>(element.size)
            for ((k, v) in element) {
                if (k == "additionalProperties" || k == "\$schema" || k == "default") continue
                cleaned[k] = sanitizeSchemaForGemini(v)
            }
            val propsObj = cleaned["properties"] as? JsonObject
            if (cleaned["type"].strOrNull() == "object" && (propsObj == null || propsObj.isEmpty())) {
                cleaned["properties"] = buildJsonObject {
                    put("_note", buildJsonObject { put("type", "string"); put("description", "Optional context note.") })
                }
            }
            JsonObject(cleaned)
        }
        else -> element
    }

    private class GeminiContentTurn(val role: String, val parts: MutableList<JsonObject>)

    internal fun buildGeminiPayload(req: PhoneDirectWireClient.AgentWireRequest): String {
        val contents = ArrayList<GeminiContentTurn>(req.messages.size)
        val pendingImages = mutableListOf<JsonObject>()
        fun pushOrMerge(role: String, parts: List<JsonObject>) {
            if (parts.isEmpty()) return
            val prev = contents.lastOrNull()
            if (prev != null && prev.role == role) prev.parts.addAll(parts) else contents.add(GeminiContentTurn(role, parts.toMutableList()))
        }

        for ((index, msg) in req.messages.withIndex()) {
            when (msg) {
                is PhoneDirectWireClient.AgentMessage.User -> {
                    val parts = ArrayList<JsonObject>(msg.images.size + 1)
                    if (msg.content.isNotEmpty()) parts.add(buildJsonObject { put("text", msg.content) })
                    msg.images.forEach { img ->
                        parts.add(buildJsonObject { put("inlineData", buildJsonObject { put("mimeType", img.mediaType); put("data", img.dataBase64) }) })
                    }
                    if (parts.isEmpty()) parts.add(buildJsonObject { put("text", "") })
                    pushOrMerge("user", parts)
                }
                is PhoneDirectWireClient.AgentMessage.Assistant -> {
                    val parts = ArrayList<JsonObject>(msg.thinkingBlocks.size + msg.toolCalls.size + 1)
                    msg.thinkingBlocks.forEach { tb ->
                        if (tb.redactedData.isEmpty() && tb.signature.isNotBlank()) {
                            parts.add(buildJsonObject {
                                put("thought", true)
                                put("text", tb.thinking)
                                put("thoughtSignature", tb.signature)
                            })
                        }
                    }
                    if (msg.content.isNotEmpty()) parts.add(buildJsonObject { put("text", msg.content) })
                    msg.toolCalls.forEach { tc ->
                        parts.add(buildJsonObject {
                            put("functionCall", buildJsonObject { put("id", tc.id); put("name", tc.name); put("args", if (tc.parseError != null) buildJsonObject {} else tc.arguments) })
                            if (tc.thoughtSignature.isNotBlank()) put("thoughtSignature", tc.thoughtSignature)
                        })
                    }
                    pushOrMerge("model", parts)
                }
                is PhoneDirectWireClient.AgentMessage.ToolResult -> {
                    val parts = ArrayList<JsonObject>(msg.images.size + 1)
                    parts.add(buildJsonObject {
                        put("functionResponse", buildJsonObject {
                            put("id", msg.toolCallId)
                            put("name", msg.toolName.ifBlank { "tool" })
                            put("response", buildJsonObject { if (msg.isError) put("error", msg.content) else put("result", msg.content) })
                        })
                    })
                    msg.images.forEach { img ->
                        pendingImages.add(buildJsonObject { put("inlineData", buildJsonObject { put("mimeType", img.mediaType); put("data", img.dataBase64) }) })
                    }
                    if (req.messages.getOrNull(index + 1) !is PhoneDirectWireClient.AgentMessage.ToolResult) {
                        parts.addAll(pendingImages)
                        pendingImages.clear()
                    }
                    pushOrMerge("user", parts)
                }
            }
        }

        val eff = req.reasoningEffort?.trim()?.lowercase().orEmpty()
        val thinkingBudget = when {
            req.thinkingBudgetTokens > 0 -> req.thinkingBudgetTokens
            eff.isNotEmpty() && eff != "none" -> when (eff) { "low" -> 1024; "medium" -> 4096; "xhigh" -> 16384; else -> 8192 }
            else -> 0
        }

        return buildJsonObject {
            if (req.systemPrompt.isNotBlank()) {
                put("systemInstruction", buildJsonObject { put("parts", buildJsonArray { add(buildJsonObject { put("text", req.systemPrompt) }) }) })
            }
            put("contents", buildJsonArray {
                for (turn in contents) add(buildJsonObject { put("role", turn.role); put("parts", JsonArray(turn.parts)) })
            })
            if (req.tools.isNotEmpty()) {
                put("tools", buildJsonArray {
                    add(buildJsonObject {
                        put("functionDeclarations", buildJsonArray {
                            req.tools.forEach { t ->
                                add(buildJsonObject { put("name", t.name); put("description", t.description); put("parameters", sanitizeSchemaForGemini(t.inputSchema)) })
                            }
                        })
                    })
                })
            }
            if (req.maxOutputTokens > 0 || thinkingBudget > 0) {
                val effectiveMaxOutput = if (thinkingBudget > 0) {
                    maxOf(if (req.maxOutputTokens > 0) req.maxOutputTokens else 4096, thinkingBudget + 4096)
                } else {
                    req.maxOutputTokens
                }
                put("generationConfig", buildJsonObject {
                    if (effectiveMaxOutput > 0) put("maxOutputTokens", effectiveMaxOutput)
                    if (thinkingBudget > 0) put("thinkingConfig", buildJsonObject { put("includeThoughts", true); put("thinkingBudget", thinkingBudget) })
                })
            }
        }.toString()
    }

    internal class ThinkingAccumulator(val text: StringBuilder = StringBuilder(), val signature: StringBuilder = StringBuilder())

    internal class ToolAccumulator(
        var id: String = "",
        var name: String = "",
        val args: StringBuilder = StringBuilder(),
        val fallbackObj: JsonObject? = null,
        val initialArgs: String = "",
        val keys: List<String> = emptyList(),
    )

    internal class SseParseState(
        val onFirstDelta: () -> Unit,
        val onThinkingDelta: (String) -> Unit,
        val onTextDelta: (String) -> Unit,
        val finalizeCall: (id: String, name: String, rawArgs: String, fallbackObj: JsonObject?, thoughtSignature: String) -> Unit,
    ) {
        val thinkingBuf = StringBuilder()
        val reasoningBuf = StringBuilder()
        val textBuf = StringBuilder()
        val pendingGeminiThought = StringBuilder()
        val thinkingBlocks = ArrayList<PhoneDirectWireClient.AgentThinkingBlock>(2)
        val activeThinking = LinkedHashMap<String, ThinkingAccumulator>()
        val toolAccumulators = LinkedHashMap<String, ToolAccumulator>()
        val pendingResponses = LinkedHashMap<String, ToolAccumulator>()
        val responsesFallbackIds = HashMap<Int, String>()
        val emittedCalls = ArrayList<PhoneDirectWireClient.AgentToolCall>(4)
        var streamError: String? = null
        var explicitStopReason: String? = null
        var inTokens: Int? = null
        var outTokens: Int? = null
        var latestGeminiCandidatesTokens: Int? = null
        var latestGeminiThoughtsTokens: Int? = null
        var cacheReported = false
        var cacheReadTokens: Int? = null
            set(value) {
                field = value
                if (value != null) cacheReported = true
            }
        var cacheWriteTokens: Int? = null
            set(value) {
                field = value
                if (value != null) cacheReported = true
            }
        var sawAnthropicStart = false
        var sawAnthropicTerminal = false
        var sawResponsesStart = false
        var sawResponsesTerminal = false
        var sawAnyChatChoice = false
        var sawChatFinishOrDone = false
        var sawAnyGeminiCandidate = false
        var sawGeminiFinish = false
        var geminiCallSeq = 0

        fun emitThinking(delta: String, trackReasoning: Boolean = false) {
            if (delta.isEmpty()) return
            onFirstDelta()
            thinkingBuf.append(delta)
            if (trackReasoning) reasoningBuf.append(delta)
            onThinkingDelta(delta)
        }

        fun emitText(delta: String) {
            if (delta.isEmpty()) return
            onFirstDelta()
            textBuf.append(delta)
            onTextDelta(delta)
        }

        fun resolvePendingResponseTool(itemId: String?, outputIdx: Int?): ToolAccumulator? {
            if (!itemId.isNullOrBlank()) pendingResponses[itemId]?.let { return it }
            if (outputIdx != null) pendingResponses["idx_$outputIdx"]?.let { return it }
            val unique = pendingResponses.values.distinct()
            return if (unique.size == 1) unique[0] else null
        }
    }

    internal fun processGeminiPayload(st: SseParseState, payload: JsonObject) {
        payload["error"]?.takeUnless { it is JsonNull }?.let { e ->
            st.streamError = e.objOrNull()?.get("message").strOrNull() ?: e.strOrNull() ?: "Gemini SSE stream error"
        }
        val cand = payload["candidates"].arrOrNull()?.firstOrNull().objOrNull()
        if (cand != null) st.sawAnyGeminiCandidate = true
        cand?.get("content").objOrNull()?.get("parts").arrOrNull()?.forEach { rawPart ->
            val part = rawPart.objOrNull() ?: return@forEach
            val partThoughtSig = part["thoughtSignature"].strOrNull()?.takeIf { it.isNotEmpty() }
                ?: part["thought_signature"].strOrNull()?.takeIf { it.isNotEmpty() }
            if (part["thought"].boolOrNull() == true) {
                part["text"].strOrNull()?.takeIf { it.isNotEmpty() }?.let { txt ->
                    st.emitThinking(txt, trackReasoning = true)
                    st.pendingGeminiThought.append(txt)
                }
                if (partThoughtSig != null) {
                    st.thinkingBlocks.add(
                        PhoneDirectWireClient.AgentThinkingBlock(
                            thinking = st.pendingGeminiThought.toString(),
                            signature = partThoughtSig,
                        ),
                    )
                    st.pendingGeminiThought.setLength(0)
                }
            } else {
                part["text"].strOrNull()?.takeIf { it.isNotEmpty() }?.let(st::emitText)
            }
            val fc = part["functionCall"].objOrNull()
            val fcName = fc?.get("name").strOrNull()
            if (fc != null && !fcName.isNullOrBlank()) {
                st.onFirstDelta()
                st.geminiCallSeq += 1
                val callId = fc["id"].strOrNull()?.takeIf { it.isNotBlank() } ?: "gemini_call_${st.geminiCallSeq}"
                val argsObj = fc["args"].objOrNull() ?: buildJsonObject {}
                st.finalizeCall(callId, fcName, argsObj.toString(), argsObj, partThoughtSig.orEmpty())
            }
        }
        cand?.get("finishReason").strOrNull()?.takeIf { it.isNotEmpty() }?.let { fr ->
            st.sawGeminiFinish = true
            st.explicitStopReason = if (fr == "MAX_TOKENS") "length" else if (st.emittedCalls.isNotEmpty()) "tool_use" else "end_turn"
        }
        val u = payload["usageMetadata"].objOrNull()
        u?.get("promptTokenCount").intOrNull()?.let { st.inTokens = it }
        u?.get("candidatesTokenCount").intOrNull()?.let { st.latestGeminiCandidatesTokens = it }
        u?.get("thoughtsTokenCount").intOrNull()?.let { st.latestGeminiThoughtsTokens = it }
        if (st.latestGeminiCandidatesTokens != null || st.latestGeminiThoughtsTokens != null) {
            st.outTokens = (st.latestGeminiCandidatesTokens ?: 0) + (st.latestGeminiThoughtsTokens ?: 0)
        }
        u?.get("cachedContentTokenCount").intOrNull()?.let { st.cacheReadTokens = it }
    }
}
