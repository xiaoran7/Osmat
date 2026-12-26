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
import java.net.HttpURLConnection
import java.net.MalformedURLException
import java.net.URI
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import javax.net.ssl.SSLException

/**
 * Multi-protocol payload builders (Anthropic Messages, OpenAI Responses, OpenAI Chat Completions,
 * Native Google Gemini v1beta), multimodal image encoding, Gemini schema sanitization,
 * and pre-first-delta retry/backoff helpers for [PhoneDirectWireClient].
 *
 * Author: Tanner
 */
internal object PhoneWireGeminiAndPayloads {

    val RETRYABLE_STATUS_CODES: Set<Int> = setOf(429, 502, 503, 504, 520, 522, 524, 529)
    const val MAX_RETRIES: Int = 2
    val RETRY_DELAYS_MS: LongArray = longArrayOf(600L, 1500L)
    private const val MAX_RETRY_AFTER_MS: Long = 60_000L
    internal const val ERROR_STREAM_MAX_CHARS: Int = 4096

    private val URL_QUERY_SECRET_REGEX =
        Regex("""([?&](?:auth|token|osmat_token|api_key|key|password|secret)=)[^&\s)'"]+""", RegexOption.IGNORE_CASE)
    private val URL_USERINFO_SECRET_REGEX =
        Regex("""(https?://|wss?://)[^@\s/]+@""", RegexOption.IGNORE_CASE)
    private val BEARER_TOKEN_REGEX =
        Regex("""\b(Bearer[ \t]+)[^\s'",;)}\]]+""", RegexOption.IGNORE_CASE)
    private val CF_ACCESS_SECRET_HEADER_REGEX =
        Regex("""(CF-Access-Client-Secret["']?\s*[:=]\s*["']?)[^\s,;'"}\]]+""", RegexOption.IGNORE_CASE)

    private val CLEAN_BASE_V1BETA_REGEX = Regex("/v1beta(?:/models)?$", RegexOption.IGNORE_CASE)
    private val GEMINI_NAME_PREFIX = Regex("^(?:(?:google|gemini)/)?(?:models/)?", RegexOption.IGNORE_CASE)
    private val CLEAN_BASE_V1_REGEX = Regex("/v1(?:/(?:models|chat/completions|responses|messages))?$", RegexOption.IGNORE_CASE)
    private val ANTHROPIC_THINKING_MODEL_REGEX = Regex("claude-(?:3[.-]7|[45]|opus-[45]|sonnet-[45]|haiku-[45])", RegexOption.IGNORE_CASE)
    private val ANTHROPIC_TOOL_ID_REGEX = Regex("^[a-zA-Z0-9_-]+$")
    private val ANTHROPIC_TOOL_ID_INVALID_CHARS_REGEX = Regex("[^a-zA-Z0-9_-]+")
    private const val ANTHROPIC_TOOL_ID_BASE_MAX_LEN = 48
    private val GEMINI_MODEL_REGEX = Regex("(?:^|/)gemini-", RegexOption.IGNORE_CASE)
    private val OPENAI_MAX_COMPLETION_TOKENS_MODEL_REGEX = Regex("^(?:o[134](?:$|[-._])|gpt-5)", RegexOption.IGNORE_CASE)
    private val OPENAI_REASONING_EFFORT_MODEL_REGEX = Regex("^(?:o[134](?:$|[-._])|gpt-5|deepseek-r1|qwq)", RegexOption.IGNORE_CASE)
    private val OPENAI_NON_REASONING_MODEL_REGEX = Regex("^(?:gpt-3\\.5|gpt-4(?!\\d))", RegexOption.IGNORE_CASE)

    fun isBareOpenAiBase(rawBaseUrl: String): Boolean =
        rawBaseUrl.trim().trimEnd('/').endsWith("/openai", ignoreCase = true)

    fun resolveCleanBase(rawBaseUrl: String): String = rawBaseUrl.trim()
        .trimEnd('/')
        .replace(CLEAN_BASE_V1BETA_REGEX, "")
        .replace(CLEAN_BASE_V1_REGEX, "")
        .trimEnd('/')

    fun stripProviderPrefix(modelId: String): String {
        val idx = modelId.lastIndexOf('/')
        return if (idx == -1) modelId.trim() else modelId.substring(idx + 1).trim()
    }

    fun resolveTargetUrl(
        validatedBaseUrl: String,
        protocol: PhoneDirectWireClient.WireProtocol,
        modelId: String,
        bareOpenAiBase: Boolean = isBareOpenAiBase(validatedBaseUrl),
    ): String {
        val trimmedBase = validatedBaseUrl.trimEnd('/')
        if (protocol == PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS && bareOpenAiBase) {
            return "$trimmedBase/chat/completions"
        }
        if (protocol != PhoneDirectWireClient.WireProtocol.GEMINI) return trimmedBase + protocol.endpointPath
        // Keep gateway routes intact, including the first path segment.
        val name = modelId.trim().replaceFirst(GEMINI_NAME_PREFIX, "")
        val encodedModel = URLEncoder.encode(name, "UTF-8").replace("+", "%20")
        return "$trimmedBase/v1beta/models/$encodedModel:streamGenerateContent?alt=sse"
    }

    fun parseRetryAfterMs(
        headerVal: String?,
        fallbackMs: Long,
        retryAfterMsHeader: String? = null,
    ): Long {
        val rawMs = retryAfterMsHeader?.trim().orEmpty()
        if (rawMs.isNotEmpty()) {
            val ms = rawMs.toDoubleOrNull()
            if (ms != null && ms.isFinite() && ms >= 0.0) {
                return Math.round(ms).coerceIn(100L, MAX_RETRY_AFTER_MS)
            }
        }
        val trimmed = headerVal?.trim().orEmpty()
        if (trimmed.isEmpty()) return fallbackMs
        val secs = trimmed.toDoubleOrNull()
        if (secs != null && secs.isFinite() && secs >= 0.0) {
            return Math.round(secs * 1000.0).coerceIn(100L, MAX_RETRY_AFTER_MS)
        }
        val parsedMs = runCatching {
            ZonedDateTime.parse(trimmed, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()
        }.getOrNull()
        return if (parsedMs != null) (parsedMs - System.currentTimeMillis()).coerceIn(100L, MAX_RETRY_AFTER_MS) else fallbackMs
    }

    fun isRetryableTransportError(err: Throwable): Boolean =
        err !is CancellationException &&
            err !is MalformedURLException &&
            err !is IllegalArgumentException &&
            err !is SecurityException &&
            err !is SSLException &&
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

    internal fun readBoundedErrorText(conn: HttpURLConnection, maxChars: Int = ERROR_STREAM_MAX_CHARS): String =
        runCatching {
            val stream = conn.errorStream ?: return@runCatching ""
            stream.bufferedReader(StandardCharsets.UTF_8).use { reader ->
                val sb = StringBuilder(minOf(maxChars, 512))
                val buf = CharArray(1024)
                var remaining = maxChars
                while (remaining > 0) {
                    val n = reader.read(buf, 0, minOf(buf.size, remaining))
                    if (n <= 0) break
                    sb.append(buf, 0, n)
                    remaining -= n
                }
                sb.toString()
            }
        }.getOrDefault("")

    internal fun redactErrorText(
        rawMessage: String,
        secretToRedact: String?,
        extraHeaders: Map<String, String> = emptyMap(),
    ): String {
        var redacted = rawMessage
            .replace(URL_QUERY_SECRET_REGEX, "$1***")
            .replace(URL_USERINFO_SECRET_REGEX, "$1***@")
            .replace(BEARER_TOKEN_REGEX, "$1***")
            .replace(CF_ACCESS_SECRET_HEADER_REGEX, "$1***")
        val trimmedSecret = secretToRedact?.trim().orEmpty()
        if (trimmedSecret.length >= 6) {
            redacted = redacted.replace(trimmedSecret, "***")
        }
        for ((k, v) in extraHeaders) {
            if (k.equals("CF-Access-Client-Secret", ignoreCase = true)) {
                val cfSecret = v.trim()
                if (cfSecret.length >= 6) redacted = redacted.replace(cfSecret, "***")
            }
        }
        return redacted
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
            "minimal" -> 1024
            "low" -> 2048
            "medium" -> 4096
            "xhigh" -> 16384
            else -> 8192
        }
    }

    private fun openAiEffort(req: PhoneDirectWireClient.AgentWireRequest): String? {
        val model = stripProviderPrefix(req.modelId).lowercase()
        val eff = req.reasoningEffort?.trim()?.lowercase()
        when (eff) {
            "minimal", "max", "ultra", "persistent" ->
                return if (req.thinkingBudgetTokens <= 0 && OPENAI_NON_REASONING_MODEL_REGEX.containsMatchIn(model)) null else eff
        }
        if (req.thinkingBudgetTokens <= 0 && !OPENAI_REASONING_EFFORT_MODEL_REGEX.containsMatchIn(model)) return null
        return when (eff) {
            "none" -> if (model.startsWith("o")) null else eff
            "xhigh" -> if (model.startsWith("o")) "high" else eff
            "low", "medium", "high" -> eff
            else -> null
        }
    }

    internal fun supportsGeminiThinking(modelId: String): Boolean {
        val lower = modelId.trim().lowercase()
        return lower.contains("gemini-2.5") ||
            lower.contains("gemini-3") ||
            lower.contains("gemini-4") ||
            lower.contains("thinking")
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
        return !path.endsWith("/openai") && !path.contains("/openai/")
    }

    private fun toAnthropicImageBlock(img: PhoneDirectWireClient.WireImageAttachment): JsonObject = buildJsonObject {
        put("type", "image")
        put("source", buildJsonObject { put("type", "base64"); put("media_type", img.mediaType); put("data", img.dataBase64) })
    }

    private class AnthropicTurn(val role: String, var textOnly: String?, val blocks: MutableList<JsonObject>)

    private fun createAnthropicToolIdNormalizer(
        messages: List<PhoneDirectWireClient.AgentMessage>,
    ): (String) -> String {
        val mapped = HashMap<String, String>()
        val used = HashSet<String>()
        for (msg in messages) {
            when (msg) {
                is PhoneDirectWireClient.AgentMessage.Assistant -> {
                    for (tc in msg.toolCalls) {
                        if (ANTHROPIC_TOOL_ID_REGEX.matches(tc.id)) {
                            mapped[tc.id] = tc.id
                            used.add(tc.id)
                        }
                    }
                }
                is PhoneDirectWireClient.AgentMessage.ToolResult -> {
                    if (ANTHROPIC_TOOL_ID_REGEX.matches(msg.toolCallId)) {
                        mapped[msg.toolCallId] = msg.toolCallId
                        used.add(msg.toolCallId)
                    }
                }
                else -> Unit
            }
        }
        return { rawId ->
            mapped[rawId] ?: if (ANTHROPIC_TOOL_ID_REGEX.matches(rawId)) {
                mapped[rawId] = rawId
                used.add(rawId)
                rawId
            } else {
                val cleaned = rawId
                    .replace(ANTHROPIC_TOOL_ID_INVALID_CHARS_REGEX, "_")
                    .trim('_')
                    .take(ANTHROPIC_TOOL_ID_BASE_MAX_LEN)
                val base = cleaned.ifEmpty { "tool" }
                var candidate = base
                var suffix = 2
                while (!used.add(candidate)) {
                    candidate = "${base}_${suffix++}"
                }
                mapped[rawId] = candidate
                candidate
            }
        }
    }

    private fun buildAnthropicPayload(req: PhoneDirectWireClient.AgentWireRequest): String {
        val budgetTokens = resolveAnthropicThinkingBudget(req)
        val safeMaxTokens = if (budgetTokens > 0) maxOf(req.maxOutputTokens, budgetTokens + 4096) else req.maxOutputTokens
        val normalizeToolId = createAnthropicToolIdNormalizer(req.messages)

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
                        if (msg.content.isNotBlank()) blocks.add(buildJsonObject { put("type", "text"); put("text", msg.content) })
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
                                put("type", "tool_use"); put("id", normalizeToolId(tc.id)); put("name", tc.name)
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
                            put("type", "tool_result"); put("tool_use_id", normalizeToolId(tr.toolCallId))
                            if (tr.images.isNotEmpty()) {
                                put("content", buildJsonArray {
                                    if (tr.content.isNotBlank()) add(buildJsonObject { put("type", "text"); put("text", tr.content) })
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
                if (text.isEmpty()) return@let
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
        val usesMaxCompletionTokens = OPENAI_MAX_COMPLETION_TOKENS_MODEL_REGEX.containsMatchIn(stripProviderPrefix(req.modelId))
        return buildJsonObject {
            put("model", req.modelId)
            put("stream", true)
            put("stream_options", buildJsonObject { put("include_usage", true) })
            if (effort != null) put("reasoning_effort", effort)
            if (req.maxOutputTokens > 0) {
                put(if (usesMaxCompletionTokens) "max_completion_tokens" else "max_tokens", req.maxOutputTokens)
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

    private class GeminiContentTurn(
        val role: String,
        val parts: MutableList<JsonObject>,
        val isFunctionResponse: Boolean = false,
    )

    internal fun buildGeminiPayload(req: PhoneDirectWireClient.AgentWireRequest): String {
        val contents = ArrayList<GeminiContentTurn>(req.messages.size)
        val pendingImages = mutableListOf<JsonObject>()
        fun pushOrMerge(role: String, parts: List<JsonObject>, isFunctionResponse: Boolean = false) {
            if (parts.isEmpty()) return
            val prev = contents.lastOrNull()
            if (prev != null && prev.role == role && prev.isFunctionResponse == isFunctionResponse) {
                prev.parts.addAll(parts)
            } else {
                contents.add(GeminiContentTurn(role, parts.toMutableList(), isFunctionResponse))
            }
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
                    val trailingTextSigs = ArrayDeque<String>()
                    msg.thinkingBlocks.forEach { tb ->
                        if (tb.redactedData.isEmpty() && tb.signature.isNotBlank()) {
                            if (tb.thinking.isNotEmpty()) {
                                parts.add(buildJsonObject {
                                    put("thought", true)
                                    put("text", tb.thinking)
                                    put("thoughtSignature", tb.signature)
                                })
                            } else {
                                trailingTextSigs.addLast(tb.signature)
                            }
                        }
                    }
                    if (msg.content.isNotEmpty()) {
                        val textSig = trailingTextSigs.removeFirstOrNull()
                        parts.add(buildJsonObject {
                            put("text", msg.content)
                            if (textSig != null) put("thoughtSignature", textSig)
                        })
                    }
                    while (trailingTextSigs.isNotEmpty()) {
                        val sig = trailingTextSigs.removeFirst()
                        parts.add(buildJsonObject {
                            put("text", "")
                            put("thoughtSignature", sig)
                        })
                    }
                    msg.toolCalls.forEach { tc ->
                        parts.add(buildJsonObject {
                            put("functionCall", buildJsonObject { put("id", tc.id); put("name", tc.name); put("args", if (tc.parseError != null) buildJsonObject {} else tc.arguments) })
                            if (tc.thoughtSignature.isNotBlank()) put("thoughtSignature", tc.thoughtSignature)
                        })
                    }
                    pushOrMerge("model", parts)
                }
                is PhoneDirectWireClient.AgentMessage.ToolResult -> {
                    val toolName = msg.toolName.ifBlank { "tool" }
                    val fnPart = buildJsonObject {
                        put("functionResponse", buildJsonObject {
                            put("id", msg.toolCallId)
                            put("name", toolName)
                            put("response", buildJsonObject { if (msg.isError) put("error", msg.content) else put("result", msg.content) })
                        })
                    }
                    pushOrMerge("user", listOf(fnPart), isFunctionResponse = true)
                    if (msg.images.isNotEmpty()) {
                        pendingImages.add(buildJsonObject { put("text", "[Visual output from tool $toolName]") })
                        msg.images.forEach { img ->
                            pendingImages.add(buildJsonObject { put("inlineData", buildJsonObject { put("mimeType", img.mediaType); put("data", img.dataBase64) }) })
                        }
                    }
                    if (req.messages.getOrNull(index + 1) !is PhoneDirectWireClient.AgentMessage.ToolResult && pendingImages.isNotEmpty()) {
                        pushOrMerge("user", pendingImages.toList(), isFunctionResponse = false)
                        pendingImages.clear()
                    }
                }
            }
        }

        val eff = req.reasoningEffort?.trim()?.lowercase().orEmpty()
        val thinkingBudget = when {
            req.thinkingBudgetTokens > 0 -> req.thinkingBudgetTokens
            eff.isNotEmpty() && eff != "none" && supportsGeminiThinking(req.modelId) ->
                when (eff) { "minimal" -> 512; "low" -> 1024; "medium" -> 4096; "xhigh" -> 16384; else -> 8192 }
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
}
