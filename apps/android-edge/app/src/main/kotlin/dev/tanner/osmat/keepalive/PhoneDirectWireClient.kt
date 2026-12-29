package dev.tanner.osmat.keepalive

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.io.StringReader
import java.net.HttpURLConnection
import java.net.URI
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean

private val exhaustedQuota = Regex(
    """\b(?:usage[_ -]?limit[_ -]?(?:reached|exceeded)|insufficient_quota|quota_exceeded|quota_exhausted|billing_hard_limit_reached)\b|(?:hit|reached|exceeded) (?:your |the )?(?:current )?(?:usage limit|quota)\b|额度(?:已)?(?:用尽|耗尽|不足)""", RegexOption.IGNORE_CASE)

/**
 * Native background HTTP/SSE multi-protocol wire client talking directly to Magpie / OpenAI /
 * Anthropic / Native Gemini v1beta endpoints (`/v1/messages`, `/v1/responses`,
 * `/v1/chat/completions`, `/v1beta/models/{model}:streamGenerateContent?alt=sse`).
 *
 * Author: Tanner
 */
open class PhoneDirectWireClient(
    private val connectTimeoutMs: Int = 10_000,
    private val readTimeoutMs: Int = 90_000,
) {
    enum class WireProtocol(val endpointPath: String) {
        MESSAGES("/v1/messages"),
        RESPONSES("/v1/responses"),
        CHAT_COMPLETIONS("/v1/chat/completions"),
        GEMINI("/v1beta"),
        ;

        companion object {
            fun fromWireName(raw: String?): WireProtocol = when (raw?.trim()?.lowercase()) {
                "messages", "anthropic", "anthropic-messages", "/v1/messages" -> MESSAGES
                "responses", "openai-responses", "/v1/responses" -> RESPONSES
                "gemini", "gemini-generate-content", "/v1beta", "google" -> GEMINI
                else -> CHAT_COMPLETIONS
            }

            private val OPENAI_RESPONSES_MODEL_REGEX = Regex("^(?:gpt-5|o[134](?:$|[-._]))")

            fun resolveEffectiveProtocol(
                rawProtocol: String?,
                baseUrl: String,
                modelId: String? = null,
            ): WireProtocol {
                when (rawProtocol?.trim()?.lowercase().orEmpty()) {
                    "messages", "anthropic", "anthropic-messages", "/v1/messages" -> return MESSAGES
                    "responses", "openai-responses", "/v1/responses" -> return RESPONSES
                    "gemini", "gemini-generate-content", "/v1beta", "google" -> return GEMINI
                }
                val cleanBase = baseUrl.trim().lowercase().trimEnd('/')
                val parsed = runCatching { URI.create(cleanBase) }.getOrNull()
                val host = parsed?.host?.lowercase().orEmpty()
                val path = parsed?.path?.lowercase()?.trimEnd('/') ?: cleanBase
                if (path.endsWith("/openai") || path.contains("/openai/")) {
                    return CHAT_COMPLETIONS
                }
                if (PhoneWireOpenRouterReasoning.isOpenRouterHost(host)) return CHAT_COMPLETIONS
                if (host == "generativelanguage.googleapis.com" || path.endsWith("/v1beta")) {
                    return GEMINI
                }
                if (host == "api.anthropic.com") return MESSAGES
                return resolveProtocolForModel(modelId)
            }

            private fun resolveProtocolForModel(modelId: String?): WireProtocol {
                val lower = modelId?.trim()?.lowercase().orEmpty()
                if (lower.isEmpty()) return CHAT_COMPLETIONS
                if (lower.startsWith("anthropic/") || lower.contains("claude")) return MESSAGES
                if (lower.startsWith("google/") || lower.contains("gemini")) return GEMINI
                val bare = lower.substringAfterLast('/')
                if (OPENAI_RESPONSES_MODEL_REGEX.containsMatchIn(bare) || bare.contains("codex")) {
                    return RESPONSES
                }
                return CHAT_COMPLETIONS
            }
        }
    }

    data class WireTurnRequest(
        val baseUrl: String,
        val apiKey: String?,
        val modelId: String,
        val prompt: String,
        val protocol: WireProtocol = WireProtocol.CHAT_COMPLETIONS,
        val sessionId: String? = null,
        val temperature: Double? = null,
        val topP: Double? = null,
        val maxOutputTokens: Int? = null,
    )

    data class WireTurnOutcome(
        val ok: Boolean,
        val statusCode: Int,
        val protocol: WireProtocol,
        val fullText: String,
        val errorMessage: String? = null,
    )

    data class WireImageAttachment(
        val mediaType: String,
        val dataBase64: String,
        val name: String? = null,
    )

    data class AgentThinkingBlock(
        val thinking: String = "",
        val signature: String = "",
        val redactedData: String = "",
        val reasoningDetail: JsonObject? = null,
        val reasoningDetailOrigin: String = "",
    )

    data class AgentTokenUsage(
        val inputTokens: Int? = null,
        val outputTokens: Int? = null,
        val cacheReadTokens: Int? = null,
        val cacheWriteTokens: Int? = null,
        val cacheInputTokens: Int? = null,
        val totalInputTokens: Int? = null,
    )

    data class AgentToolSpec(
        val name: String,
        val description: String,
        val inputSchema: JsonObject,
    )

    data class AgentToolCall(
        val id: String,
        val name: String,
        val argumentsJson: String,
        val arguments: JsonObject,
        val parseError: String? = null,
        val thoughtSignature: String = "",
    )

    sealed class AgentMessage {
        data class User(
            val content: String,
            val images: List<WireImageAttachment> = emptyList(),
            val checkpointSummary: String? = null,
            val steerId: String? = null,
        ) : AgentMessage()

        data class Assistant(
            val content: String,
            val toolCalls: List<AgentToolCall> = emptyList(),
            val thinkingBlocks: List<AgentThinkingBlock> = emptyList(),
            val reasoningContent: String = "",
        ) : AgentMessage()

        data class ToolResult(
            val toolCallId: String,
            val content: String,
            val isError: Boolean = false,
            val toolName: String = "",
            val images: List<WireImageAttachment> = emptyList(),
        ) : AgentMessage()
    }

    data class AgentWireRequest(
        val baseUrl: String,
        val apiKey: String?,
        val modelId: String,
        val systemPrompt: String = "",
        val messages: List<AgentMessage>,
        val tools: List<AgentToolSpec> = emptyList(),
        val protocol: WireProtocol = WireProtocol.CHAT_COMPLETIONS,
        val sessionId: String? = null,
        val maxOutputTokens: Int = 4096,
        val temperature: Double? = null,
        val topP: Double? = null,
        val extraHeaders: Map<String, String> = emptyMap(),
        val reasoningEffort: String? = null,
        val thinkingBudgetTokens: Int = 0,
        val supportsImageInput: Boolean = true,
        val isCancelled: (() -> Boolean)? = null,
        val onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    )

    data class AgentWireOutcome(
        val ok: Boolean,
        val statusCode: Int,
        val protocol: WireProtocol,
        val thinking: String = "",
        val text: String = "",
        val toolCalls: List<AgentToolCall> = emptyList(),
        val stopReason: String = "end_turn",
        val errorMessage: String? = null,
        val thinkingBlocks: List<AgentThinkingBlock> = emptyList(),
        val reasoningContent: String = "",
        val usage: AgentTokenUsage = AgentTokenUsage(),
    )

    private val json = Json { ignoreUnknownKeys = true }

    fun buildRequestPayload(request: WireTurnRequest): String = buildAgentPayload(
        AgentWireRequest(
            baseUrl = request.baseUrl, apiKey = request.apiKey, modelId = request.modelId,
            messages = listOf(AgentMessage.User(request.prompt)), protocol = request.protocol, sessionId = request.sessionId,
            maxOutputTokens = request.maxOutputTokens ?: 4096, temperature = request.temperature, topP = request.topP,
        ),
    )

    fun buildAgentPayload(request: AgentWireRequest): String = PhoneWireGeminiAndPayloads.buildPayload(request)

    open fun streamTurn(request: WireTurnRequest, onDelta: (String) -> Unit = {}): WireTurnOutcome {
        val out = streamAgentTurn(
            request = AgentWireRequest(
                baseUrl = request.baseUrl, apiKey = request.apiKey, modelId = request.modelId,
                messages = listOf(AgentMessage.User(request.prompt)), protocol = request.protocol, sessionId = request.sessionId,
                maxOutputTokens = request.maxOutputTokens ?: 4096, temperature = request.temperature, topP = request.topP,
            ),
            onTextDelta = onDelta,
        )
        return WireTurnOutcome(out.ok, out.statusCode, out.protocol, out.text, out.errorMessage)
    }

    open fun streamAgentTurn(
        request: AgentWireRequest,
        onThinkingDelta: (String) -> Unit = {},
        onTextDelta: (String) -> Unit = {},
    ): AgentWireOutcome {
        val bareOpenAiBase = PhoneWireGeminiAndPayloads.isBareOpenAiBase(request.baseUrl)
        val cleanBase = PhoneWireGeminiAndPayloads.resolveCleanBase(request.baseUrl)
        val validatedEndpoint = AgentHubGatewayClient.validateBaseUrl(cleanBase)
            ?: return errorOutcome(
                request.protocol, 400,
                "INSECURE_CLEARTEXT_OR_INVALID_URL: Cleartext http:// to public hosts is forbidden; use https:// or private LAN/Tailnet.",
            )
        val targetUrl = PhoneWireGeminiAndPayloads.resolveTargetUrl(validatedEndpoint.baseUrl, request.protocol, request.modelId, bareOpenAiBase)
        val bodyBytes = buildAgentPayload(request).toByteArray(StandardCharsets.UTF_8)
        var firstDeltaEmitted = false

        for (attempt in 0..PhoneWireGeminiAndPayloads.MAX_RETRIES) {
            if (isRequestCancelled(request)) return cancelledOutcome(request.protocol)
            val conn = openWireConnection(targetUrl, request)
            val abortedByHook = AtomicBoolean(false)
            val closeConn: () -> Unit = { runCatching { conn.disconnect() } }
            val abortHook: () -> Unit = {
                abortedByHook.set(true)
                closeConn()
            }
            val isAttemptCancelled: () -> Boolean = { abortedByHook.get() || isRequestCancelled(request) }
            request.onAbortableConnection?.invoke(abortHook)
            try {
                if (isAttemptCancelled()) {
                    closeConn()
                    return cancelledOutcome(request.protocol)
                }
                conn.setFixedLengthStreamingMode(bodyBytes.size)
                conn.outputStream.use { out -> out.write(bodyBytes); out.flush() }
                if (isAttemptCancelled()) {
                    closeConn()
                    return cancelledOutcome(request.protocol)
                }
                val code = LoopbackHttpSupport.readResponseCodeSafely(conn, isAttemptCancelled)
                if (code in 300..399) {
                    closeConn()
                    return errorOutcome(request.protocol, code, "HTTP $code: Redirect blocked for security; configure the final API endpoint directly.")
                }
                if (code !in 200..299) {
                    val errBody = PhoneWireGeminiAndPayloads.readBoundedErrorText(conn)
                    val retryAfterMsHeader = conn.getHeaderField("retry-after-ms")
                    val retryAfterHeader = conn.getHeaderField("Retry-After")
                    closeConn()
                    if (isAttemptCancelled()) return cancelledOutcome(request.protocol)
                    if (code in PhoneWireGeminiAndPayloads.RETRYABLE_STATUS_CODES && !exhaustedQuota.containsMatchIn(errBody) &&
                        attempt < PhoneWireGeminiAndPayloads.MAX_RETRIES && !firstDeltaEmitted
                    ) {
                        val delayMs = PhoneWireGeminiAndPayloads.parseRetryAfterMs(
                            headerVal = retryAfterHeader,
                            fallbackMs = PhoneWireGeminiAndPayloads.RETRY_DELAYS_MS[attempt],
                            retryAfterMsHeader = retryAfterMsHeader,
                        )
                        if (PhoneWireGeminiAndPayloads.sleepCancellable(delayMs, isAttemptCancelled)) continue
                        return cancelledOutcome(request.protocol)
                    }
                    val safeErrBody = redactErrorText(errBody, request.apiKey, request.extraHeaders).take(280)
                    return errorOutcome(request.protocol, code, "HTTP $code: $safeErrBody")
                }
                val rawContentType = conn.getHeaderField("Content-Type")
                if (!rawContentType.isNullOrBlank()) {
                    val mediaType = rawContentType.substringBefore(';').trim().lowercase()
                    if (mediaType.isNotEmpty() && mediaType != "text/event-stream") {
                        val rawBody = runCatching {
                            conn.inputStream.bufferedReader(StandardCharsets.UTF_8).use { reader ->
                                val buf = CharArray(512)
                                val n = reader.read(buf)
                                if (n > 0) String(buf, 0, n) else ""
                            }
                        }.getOrDefault("")
                        closeConn()
                        val detail = redactErrorText(rawBody.trim(), request.apiKey, request.extraHeaders)
                            .take(280)
                            .ifEmpty { "Expected text/event-stream, received $mediaType" }
                        return errorOutcome(request.protocol, code, "Unexpected HTTP $code Content-Type ($mediaType): $detail")
                    }
                }
                val parsed = BufferedReader(InputStreamReader(conn.inputStream, StandardCharsets.UTF_8), 16 * 1024).use { reader ->
                    parseSseReader(reader, request.protocol, code, { firstDeltaEmitted = true }, onThinkingDelta, onTextDelta, request.tools, isAttemptCancelled, request.baseUrl)
                }
                closeConn()
                return if (parsed.errorMessage != null) {
                    parsed.copy(errorMessage = redactErrorText(parsed.errorMessage, request.apiKey, request.extraHeaders))
                } else {
                    parsed
                }
            } catch (e: CancellationException) {
                closeConn()
                throw e
            } catch (e: Exception) {
                closeConn()
                if (isAttemptCancelled()) return cancelledOutcome(request.protocol)
                if (!firstDeltaEmitted && attempt < PhoneWireGeminiAndPayloads.MAX_RETRIES && PhoneWireGeminiAndPayloads.isRetryableTransportError(e)) {
                    if (PhoneWireGeminiAndPayloads.sleepCancellable(PhoneWireGeminiAndPayloads.RETRY_DELAYS_MS[attempt], isAttemptCancelled)) continue
                    return cancelledOutcome(request.protocol)
                }
                val safeMsg = redactErrorText(e.message ?: e::class.java.simpleName, request.apiKey, request.extraHeaders)
                return errorOutcome(request.protocol, 0, safeMsg)
            } finally {
                request.onAbortableConnection?.invoke(null)
            }
        }
        return errorOutcome(request.protocol, 0, "Wire request failed after retries.")
    }

    private fun isRequestCancelled(request: AgentWireRequest): Boolean =
        request.isCancelled?.invoke() == true || Thread.currentThread().isInterrupted

    private fun cancelledOutcome(protocol: WireProtocol): AgentWireOutcome =
        AgentWireOutcome(ok = false, statusCode = 0, protocol = protocol, stopReason = "cancelled", errorMessage = "Wire request cancelled.")

    private fun errorOutcome(protocol: WireProtocol, code: Int, message: String): AgentWireOutcome =
        AgentWireOutcome(ok = false, statusCode = code, protocol = protocol, stopReason = "error", errorMessage = message)

    private fun openWireConnection(targetUrl: String, request: AgentWireRequest): HttpURLConnection =
        (URI.create(targetUrl).toURL().openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            instanceFollowRedirects = false
            connectTimeout = connectTimeoutMs
            readTimeout = readTimeoutMs
            doInput = true
            doOutput = true
            useCaches = false
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
            setRequestProperty("Accept", "text/event-stream, application/json")
            setRequestProperty("Accept-Encoding", "identity")
            setRequestProperty("User-Agent", "osmat-android/${LoopbackControlServer.SERVER_VERSION}")
            if (request.protocol == WireProtocol.MESSAGES) {
                setRequestProperty("anthropic-version", "2023-06-01")
            }
            if (!request.apiKey.isNullOrBlank()) {
                val key = request.apiKey.trim()
                if (request.protocol == WireProtocol.GEMINI) setRequestProperty("x-goog-api-key", key)
                else setRequestProperty("Authorization", "Bearer $key")
                if (request.protocol == WireProtocol.MESSAGES) {
                    setRequestProperty("x-api-key", key)
                }
            }
            for ((k, v) in request.extraHeaders) {
                if (k.isNotBlank() && v.isNotBlank()) setRequestProperty(k, v)
            }
        }

    internal fun parseSsePayloadForTest(
        rawSseText: String,
        protocol: WireProtocol = WireProtocol.CHAT_COMPLETIONS,
        onThinkingDelta: (String) -> Unit = {},
        onTextDelta: (String) -> Unit = {},
        isCancelled: (() -> Boolean)? = null,
        baseUrl: String = "",
    ): AgentWireOutcome = BufferedReader(StringReader(rawSseText)).use { reader ->
        parseSseReader(reader, protocol, 200, {}, onThinkingDelta, onTextDelta, isCancelled = isCancelled, baseUrl = baseUrl)
    }

    internal fun parseSseReaderForTest(
        reader: BufferedReader,
        protocol: WireProtocol = WireProtocol.CHAT_COMPLETIONS,
        onThinkingDelta: (String) -> Unit = {},
        onTextDelta: (String) -> Unit = {},
        isCancelled: (() -> Boolean)? = null,
    ): AgentWireOutcome = parseSseReader(reader, protocol, 200, {}, onThinkingDelta, onTextDelta, isCancelled = isCancelled)

    private fun parseSseReader(
        reader: BufferedReader,
        protocol: WireProtocol,
        statusCode: Int,
        onFirstDelta: () -> Unit,
        onThinkingDelta: (String) -> Unit,
        onTextDelta: (String) -> Unit,
        tools: List<AgentToolSpec> = emptyList(),
        isCancelled: (() -> Boolean)? = null,
        baseUrl: String = "",
    ): AgentWireOutcome {
        val slotsById = mutableMapOf<String, Int>()
        val slotsByIndex = mutableMapOf<Int, Int>()
        val slotExplicitIndex = mutableMapOf<Int, Int>()
        val positions = mutableMapOf<Int, Int>()
        var activeSlot = 0
        var nextSlot = 0
        lateinit var st: PhoneWireSseProcessors.SseParseState
        fun finalizeCall(
            id: String,
            name: String,
            rawArgs: String,
            fallbackObj: JsonObject? = null,
            thoughtSignature: String = "",
        ) {
            if (name.isBlank()) return
            if (protocol == WireProtocol.RESPONSES && id.isNotBlank() && st.emittedCalls.any { it.id == id }) return
            val cleanId = id.ifBlank { "call_${st.emittedCalls.size + 1}" }
            var parseErr: String? = null
            val parsedObj = if (rawArgs.isBlank()) {
                fallbackObj ?: buildJsonObject {}
            } else {
                try {
                    json.parseToJsonElement(rawArgs).objOrNull()
                        ?: throw IllegalArgumentException("Tool arguments must be a JSON object")
                } catch (e: Exception) {
                    parseErr = e.message ?: "Malformed tool arguments JSON"
                    buildJsonObject { put("parseError", parseErr); put("rawArguments", rawArgs.take(500)) }
                }
            }
            st.emittedCalls.add(
                AgentToolCall(cleanId, name, if (rawArgs.isBlank()) parsedObj.toString() else rawArgs, parsedObj, parseErr, thoughtSignature),
            )
        }
        st = PhoneWireSseProcessors.SseParseState(onFirstDelta, onThinkingDelta, onTextDelta, baseUrl) { id, name, rawArgs, fallback, thoughtSig ->
            finalizeCall(id, name, rawArgs, fallback, thoughtSig)
        }
        var currentEvent: String? = null
        val dataLines = ArrayList<String>(4)

        fun processParsedPayload(payload: JsonObject, frameEvent: String?) {
            val evType = payload["type"].strOrNull() ?: frameEvent.orEmpty()
            if (protocol == WireProtocol.MESSAGES && evType == "ping") return
            st.sawAnyFrame = true

            when (protocol) {
                WireProtocol.MESSAGES -> when (evType) {
                    "message_start" -> {
                        st.sawAnthropicStart = true
                        val u = payload["message"].objOrNull()?.get("usage").objOrNull()
                        u?.get("input_tokens").intOrNull()?.let { st.inTokens = it }
                        u?.get("output_tokens").intOrNull()?.let { st.outTokens = it }
                        u?.get("cache_read_input_tokens").intOrNull()?.let { st.cacheReadTokens = it }
                        u?.get("cache_creation_input_tokens").intOrNull()?.let { st.cacheWriteTokens = it }
                    }
                    "content_block_start" -> {
                        val blockIdx = payload["index"].intOrNull() ?: 0
                        val idx = blockIdx.toString()
                        val block = payload["content_block"].objOrNull() ?: return
                        when (block["type"].strOrNull()) {
                            "thinking" -> {
                                val acc = st.activeThinking.getOrPut(idx) {
                                    PhoneWireSseProcessors.ThinkingAccumulator(index = blockIdx, seq = st.thinkingSeq++)
                                }
                                block["thinking"].strOrNull()?.takeIf { it.isNotEmpty() }?.let { acc.text.append(it); st.emitThinking(it) }
                                block["signature"].strOrNull()?.takeIf { it.isNotEmpty() }?.let { acc.signature.append(it) }
                            }
                            "redacted_thinking" -> block["data"].strOrNull()?.takeIf { it.isNotEmpty() }?.let {
                                st.indexedThinkingBlocks.add(
                                    PhoneWireSseProcessors.IndexedThinkingBlock(blockIdx, st.thinkingSeq++, AgentThinkingBlock(redactedData = it)),
                                )
                            }
                            "text" -> block["text"].strOrNull()?.let(st::emitText)
                            "tool_use" -> {
                                onFirstDelta()
                                st.toolAccumulators[idx] = PhoneWireSseProcessors.ToolAccumulator(
                                    id = block["id"].strOrNull() ?: "toolu_$idx",
                                    name = block["name"].strOrNull().orEmpty(),
                                    fallbackObj = block["input"].objOrNull(),
                                )
                            }
                        }
                    }
                    "content_block_delta" -> {
                        val blockIdx = payload["index"].intOrNull() ?: 0
                        val idx = blockIdx.toString()
                        val delta = payload["delta"].objOrNull() ?: return
                        val dType = delta["type"].strOrNull() ?: if (delta["text"].strOrNull() != null) "text_delta" else ""
                        when (dType) {
                            "thinking_delta" -> delta["thinking"].strOrNull()?.takeIf { it.isNotEmpty() }?.let {
                                st.activeThinking.getOrPut(idx) {
                                    PhoneWireSseProcessors.ThinkingAccumulator(index = blockIdx, seq = st.thinkingSeq++)
                                }.text.append(it); st.emitThinking(it)
                            }
                            "signature_delta" -> delta["signature"].strOrNull()?.takeIf { it.isNotEmpty() }?.let {
                                st.activeThinking.getOrPut(idx) {
                                    PhoneWireSseProcessors.ThinkingAccumulator(index = blockIdx, seq = st.thinkingSeq++)
                                }.signature.append(it)
                            }
                            "text_delta" -> delta["text"].strOrNull()?.let(st::emitText)
                            "input_json_delta" -> delta["partial_json"].strOrNull()?.let {
                                onFirstDelta(); st.toolAccumulators[idx]?.args?.append(it)
                            }
                        }
                    }
                    "content_block_stop" -> {
                        val idx = (payload["index"].intOrNull() ?: 0).toString()
                        st.activeThinking.remove(idx)?.let { acc ->
                            if (acc.text.isNotEmpty() || acc.signature.isNotEmpty()) {
                                st.indexedThinkingBlocks.add(
                                    PhoneWireSseProcessors.IndexedThinkingBlock(
                                        acc.index,
                                        acc.seq,
                                        AgentThinkingBlock(acc.text.toString(), acc.signature.toString()),
                                    ),
                                )
                            }
                        }
                        st.toolAccumulators.remove(idx)?.let { finalizeCall(it.id, it.name, it.args.toString(), it.fallbackObj) }
                    }
                    "message_delta" -> {
                        payload["delta"].objOrNull()?.get("stop_reason").strOrNull()?.let { sr ->
                            st.sawAnthropicTerminal = true
                            if (sr == "refusal") {
                                if (st.streamError == null) st.streamError = "Anthropic stream refused response (stop_reason: refusal)"
                                st.explicitStopReason = "error"
                            } else {
                                st.explicitStopReason = when (sr) {
                                    "max_tokens", "model_context_window_exceeded" -> "length"
                                    "tool_use" -> "tool_use"
                                    else -> "end_turn"
                                }
                            }
                        }
                        val u = payload["usage"].objOrNull()
                        u?.get("input_tokens").intOrNull()?.let { st.inTokens = it }
                        u?.get("output_tokens").intOrNull()?.let { st.outTokens = it }
                        u?.get("cache_read_input_tokens").intOrNull()?.let { st.cacheReadTokens = it }
                        u?.get("cache_creation_input_tokens").intOrNull()?.let { st.cacheWriteTokens = it }
                    }
                    "message_stop" -> st.sawAnthropicTerminal = true
                    "error" -> st.streamError = payload["error"].objOrNull()?.get("message").strOrNull()
                        ?: payload["error"].strOrNull() ?: payload["message"].strOrNull() ?: "Anthropic stream error"
                }

                WireProtocol.RESPONSES -> PhoneWireSseProcessors.processResponsesEvent(st, evType, payload)

                WireProtocol.CHAT_COMPLETIONS -> {
                    payload["error"]?.takeUnless { it is JsonNull }?.let { e ->
                        st.streamError = e.objOrNull()?.get("message").strOrNull() ?: e.strOrNull() ?: "Chat stream error"
                    }
                    val firstChoice = payload["choices"].arrOrNull()?.firstOrNull().objOrNull()
                    if (firstChoice != null) st.sawAnyChatChoice = true
                    val delta = firstChoice?.get("delta").objOrNull()
                    if (delta != null) {
                        PhoneWireOpenRouterReasoning.processChatDeltaThinking(st, delta)
                        delta["content"].strOrNull()?.let(st::emitText)
                        delta["refusal"].strOrNull()?.let(st::emitText)
                        val calls = delta["tool_calls"].arrOrNull()
                        calls?.forEachIndexed { arrPos, tcEl ->
                            val tcObj = tcEl.objOrNull() ?: return@forEachIndexed
                            onFirstDelta()
                            val explicitIdx = tcObj["index"].intOrNull()
                            val incomingId = tcObj["id"].strOrNull().orEmpty()
                            val existingById = if (incomingId.isNotEmpty()) slotsById[incomingId] else null
                            var slot = when {
                                explicitIdx != null -> {
                                    val idSlot = existingById?.takeIf { s ->
                                        val prevIdx = slotExplicitIndex[s]
                                        prevIdx == null || prevIdx == explicitIdx
                                    }
                                    idSlot ?: slotsByIndex[explicitIdx] ?: explicitIdx
                                }
                                existingById != null -> existingById
                                calls.size == 1 && incomingId.isEmpty() -> activeSlot
                                else -> positions[arrPos] ?: arrPos
                            }
                            val occupied = st.toolAccumulators[slot.toString()]?.id.orEmpty()
                            if (incomingId.isNotEmpty() && occupied.isNotEmpty() && occupied != incomingId) slot = nextSlot
                            nextSlot = maxOf(nextSlot, slot + 1)
                            if (incomingId.isNotEmpty()) slotsById[incomingId] = slot
                            if (explicitIdx != null) {
                                slotsByIndex[explicitIdx] = slot
                                slotExplicitIndex[slot] = explicitIdx
                            }
                            positions[arrPos] = slot
                            activeSlot = slot
                            val slotKey = slot.toString()
                            val acc = st.toolAccumulators.getOrPut(slotKey) { PhoneWireSseProcessors.ToolAccumulator() }
                            if (incomingId.isNotEmpty()) acc.id = incomingId
                            val fn = tcObj["function"].objOrNull()
                            fn?.get("name").strOrNull()?.takeIf { it.isNotEmpty() }?.let { n ->
                                val combined = acc.name + n
                                val cumulative = n.startsWith(acc.name) && tools.none { it.name == combined && it.name != n }
                                acc.name = if (cumulative) n else combined
                            }
                            fn?.get("arguments").strOrNull()?.let { acc.args.append(it) }
                        }
                    }
                    firstChoice?.get("finish_reason").strOrNull()?.takeIf { it.isNotEmpty() }?.let { fr ->
                        st.sawChatFinishOrDone = true
                        if (fr == "content_filter") {
                            if (st.streamError == null) st.streamError = "Chat Completions stream blocked by content_filter"
                            st.explicitStopReason = "error"
                        } else {
                            st.explicitStopReason = when (fr) {
                                "length" -> "length"
                                "tool_calls", "function_call" -> "tool_use"
                                else -> if (st.toolAccumulators.isNotEmpty() || st.emittedCalls.isNotEmpty()) "tool_use" else "end_turn"
                            }
                        }
                    }
                    PhoneWireSseProcessors.recordChatUsage(st, payload)
                }

                WireProtocol.GEMINI -> PhoneWireSseProcessors.processGeminiPayload(st, payload)
            }
        }

        fun dispatchFrame() {
            if (dataLines.isEmpty()) {
                currentEvent = null
                return
            }
            val snapshot = ArrayList(dataLines)
            val frameEvent = currentEvent
            dataLines.clear()
            currentEvent = null
            if (protocol == WireProtocol.MESSAGES && frameEvent == "ping") return
            val rawData = (if (snapshot.size == 1) snapshot[0] else snapshot.joinToString("\n")).trim()
            if (rawData.isEmpty()) return
            if (rawData == "[DONE]") {
                if (protocol == WireProtocol.CHAT_COMPLETIONS) st.sawAnyFrame = true
                st.sawChatFinishOrDone = true
                return
            }
            val joined = json.parseObjectOrNull(rawData)
            if (joined != null) {
                processParsedPayload(joined, frameEvent)
                return
            }
            if (snapshot.size > 1) {
                for (entry in snapshot) {
                    val item = entry.trim()
                    if (item.isEmpty()) continue
                    if (item == "[DONE]") {
                        if (protocol == WireProtocol.CHAT_COMPLETIONS) st.sawAnyFrame = true
                        st.sawChatFinishOrDone = true
                        continue
                    }
                    json.parseObjectOrNull(item)?.let {
                        processParsedPayload(it, frameEvent)
                    }
                }
            }
        }

        var isFirstLine = true
        var cancelledMidStream = false
        fun isAborted(): Boolean = isCancelled?.invoke() == true || Thread.currentThread().isInterrupted
        while (true) {
            if (isAborted()) {
                if (!st.sawAnyFrame) return cancelledOutcome(protocol)
                cancelledMidStream = true
                if (st.streamError == null) st.streamError = "Wire request cancelled."
                break
            }
            val rawLine = try {
                reader.readLine()
            } catch (e: IOException) {
                if (isAborted()) {
                    if (!st.sawAnyFrame) return cancelledOutcome(protocol)
                    cancelledMidStream = true
                    if (st.streamError == null) st.streamError = "Wire request cancelled."
                    break
                }
                if (!st.sawAnyFrame) throw e
                if (st.streamError == null) st.streamError = e.message?.takeIf { it.isNotBlank() } ?: e::class.java.simpleName
                break
            }
            if (isAborted()) {
                if (!st.sawAnyFrame) return cancelledOutcome(protocol)
                cancelledMidStream = true
                if (st.streamError == null) st.streamError = "Wire request cancelled."
                break
            }
            if (rawLine == null) {
                dispatchFrame()
                break
            }
            val line = if (isFirstLine) {
                isFirstLine = false
                if (rawLine.startsWith('\uFEFF')) rawLine.substring(1) else rawLine
            } else {
                rawLine
            }
            if (line.isEmpty()) {
                dispatchFrame()
                continue
            }
            if (line.startsWith(":")) continue
            if (line.startsWith("event:")) {
                currentEvent = line.removePrefix("event:").trim()
                continue
            }
            if (line.startsWith("data:")) {
                val rawVal = line.removePrefix("data:")
                dataLines.add(if (rawVal.startsWith(' ')) rawVal.substring(1) else rawVal)
            }
        }

        st.activeThinking.values.forEach { acc ->
            if (acc.text.isNotEmpty() || acc.signature.isNotEmpty()) {
                st.indexedThinkingBlocks.add(
                    PhoneWireSseProcessors.IndexedThinkingBlock(
                        acc.index,
                        acc.seq,
                        AgentThinkingBlock(acc.text.toString(), acc.signature.toString()),
                    ),
                )
            }
        }
        if (st.indexedThinkingBlocks.isNotEmpty()) {
            st.indexedThinkingBlocks.sortWith(compareBy<PhoneWireSseProcessors.IndexedThinkingBlock> { it.index }.thenBy { it.seq })
            st.indexedThinkingBlocks.forEach { st.thinkingBlocks.add(it.block) }
        }
        st.thinkingBlocks.addAll(st.openRouterReasoning.finalize())
        val remainingResponses = st.pendingResponses.values.distinct()
        if (st.streamError == null) {
            st.streamError = when (protocol) {
                WireProtocol.MESSAGES -> when {
                    !st.sawAnyFrame -> "Unexpected EOF: Anthropic SSE stream closed with no events"
                    st.toolAccumulators.isNotEmpty() || (st.sawAnthropicStart && !st.sawAnthropicTerminal) ->
                        "Unexpected EOF: Anthropic SSE stream closed before terminal event"
                    else -> null
                }
                WireProtocol.RESPONSES -> when {
                    !st.sawAnyFrame -> "Unexpected EOF: OpenAI Responses SSE stream closed with no events"
                    remainingResponses.isNotEmpty() || (st.sawResponsesStart && !st.sawResponsesTerminal) ->
                        "Unexpected EOF: OpenAI Responses SSE stream closed before terminal event"
                    else -> null
                }
                WireProtocol.CHAT_COMPLETIONS -> when {
                    !st.sawAnyFrame -> "Unexpected EOF: Chat Completions SSE stream closed with no events"
                    st.sawAnyChatChoice && !st.sawChatFinishOrDone ->
                        "Unexpected EOF: Chat Completions SSE stream closed before finish_reason or [DONE]"
                    else -> null
                }
                WireProtocol.GEMINI -> when {
                    !st.sawAnyFrame -> "Unexpected EOF: Gemini SSE stream closed with no events"
                    st.sawAnyGeminiCandidate && !st.sawGeminiFinish ->
                        "Unexpected EOF: Gemini SSE stream closed before finishReason"
                    else -> null
                }
            }
        }
        if (st.streamError == null) {
            st.toolAccumulators.entries
                .sortedWith(compareBy<Map.Entry<String, PhoneWireSseProcessors.ToolAccumulator>> { it.key.toIntOrNull() ?: Int.MAX_VALUE }.thenBy { it.key })
                .forEach { (_, acc) -> finalizeCall(acc.id, acc.name, acc.args.toString(), acc.fallbackObj) }
            remainingResponses.forEach { finalizeCall(it.id, it.name, it.doneArgs.ifEmpty { it.args.toString().ifEmpty { it.initialArgs } }, it.fallbackObj) }
        }

        val totalInput = when {
            protocol == WireProtocol.MESSAGES && (st.inTokens != null || st.cacheReadTokens != null || st.cacheWriteTokens != null) ->
                (st.inTokens ?: 0) + (st.cacheReadTokens ?: 0) + (st.cacheWriteTokens ?: 0)
            else -> st.inTokens
        }
        val cacheInput = if (!st.cacheReported) null else totalInput
        val usage = AgentTokenUsage(st.inTokens, st.outTokens, st.cacheReadTokens, st.cacheWriteTokens, cacheInput, totalInput)
        return if (st.streamError != null) {
            val stopReason = if (cancelledMidStream) "cancelled" else "error"
            AgentWireOutcome(false, statusCode, protocol, st.thinkingBuf.toString(), st.textBuf.toString(), st.emittedCalls, stopReason, st.streamError, st.thinkingBlocks, st.reasoningBuf.toString(), usage)
        } else {
            val finalStop = st.explicitStopReason ?: if (st.emittedCalls.isNotEmpty()) "tool_use" else "end_turn"
            AgentWireOutcome(true, statusCode, protocol, st.thinkingBuf.toString(), st.textBuf.toString(), st.emittedCalls, finalStop, null, st.thinkingBlocks, st.reasoningBuf.toString(), usage)
        }
    }

    internal fun extractDeltaText(rawJson: String): String {
        val obj = json.parseObjectOrNull(rawJson) ?: return ""
        obj["delta"]?.let { deltaEl ->
            val txt = deltaEl.objOrNull()?.get("text").strOrNull() ?: deltaEl.strOrNull()
            if (!txt.isNullOrEmpty()) return txt
        }
        return obj["choices"].arrOrNull()?.firstOrNull().objOrNull()?.get("delta").objOrNull()?.get("content").strOrNull().orEmpty()
    }

    internal fun redactErrorText(
        rawMessage: String,
        secretToRedact: String?,
        extraHeaders: Map<String, String> = emptyMap(),
    ): String = PhoneWireGeminiAndPayloads.redactErrorText(rawMessage, secretToRedact, extraHeaders)
}
