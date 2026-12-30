package dev.tanner.osmat.keepalive

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject

/**
 * Shared SSE parse state and protocol-specific event processors (OpenAI Responses & Native Gemini)
 * extracted from [PhoneDirectWireClient] and [PhoneWireGeminiAndPayloads] to maintain cohesion
 * and keep each file well below the 800-line gate.
 *
 * Author: Tanner
 */
internal object PhoneWireSseProcessors {

    internal class ThinkingAccumulator(
        val text: StringBuilder = StringBuilder(),
        val signature: StringBuilder = StringBuilder(),
        val index: Int = 0,
        val seq: Int = 0,
    )

    internal data class IndexedThinkingBlock(
        val index: Int,
        val seq: Int,
        val block: PhoneDirectWireClient.AgentThinkingBlock,
    )

    internal class ToolAccumulator(
        var id: String = "",
        var name: String = "",
        val args: StringBuilder = StringBuilder(),
        val fallbackObj: JsonObject? = null,
        val initialArgs: String = "",
        val keys: List<String> = emptyList(),
        var doneArgs: String = "",
    )

    internal class ResponseTextCollector(
        private val emit: (String) -> Unit,
    ) {
        private val byId = HashMap<String, String>()
        private val byIndex = HashMap<Int, String>()

        private fun append(id: String?, index: Int?, text: String, final: Boolean) {
            val key = id?.takeIf { it.isNotEmpty() }
            val position = index ?: if (key != null) null else 0
            val previous = key?.let { byId[it] } ?: position?.let { byIndex[it] } ?: ""
            if (final && !text.startsWith(previous)) return
            val delta = if (final) text.substring(previous.length) else text
            val next = if (final) text else previous + delta
            if (key != null) byId[key] = next
            if (position != null) byIndex[position] = next
            if (delta.isNotEmpty()) emit(delta)
        }

        fun delta(payload: JsonObject) {
            payload["delta"].strOrNull()?.let {
                append(payload["item_id"].strOrNull(), payload["output_index"].intOrNull(), it, final = false)
            }
        }

        fun complete(item: JsonObject, index: Int?) {
            val content = item["content"].arrOrNull() ?: return
            val text = buildString {
                for (raw in content) {
                    val part = raw.objOrNull() ?: continue
                    val pt = part["type"].strOrNull()
                    if (pt == "refusal") {
                        val refusal = part["refusal"].strOrNull()
                        if (refusal != null) append(refusal) else part["text"].strOrNull()?.let(::append)
                    } else if (pt == "output_text" || pt == "text") {
                        part["text"].strOrNull()?.let(::append)
                    }
                }
            }
            append(item["id"].strOrNull(), index, text, final = true)
        }
    }

    internal class SseParseState(
        private val onFirstDeltaCallback: () -> Unit,
        val onThinkingDelta: (String) -> Unit,
        val onTextDelta: (String) -> Unit,
        val baseUrl: String = "",
        val finalizeCall: (id: String, name: String, rawArgs: String, fallbackObj: JsonObject?, thoughtSignature: String) -> Unit,
    ) {
        val openRouterReasoning = PhoneWireOpenRouterReasoning.Accumulator(baseUrl)
        val thinkingBuf = StringBuilder()
        val reasoningBuf = StringBuilder()
        val textBuf = StringBuilder()
        val responseTextCollector = ResponseTextCollector(::emitText)
        val pendingGeminiThought = StringBuilder()
        val thinkingBlocks = ArrayList<PhoneDirectWireClient.AgentThinkingBlock>(2)
        val indexedThinkingBlocks = ArrayList<IndexedThinkingBlock>(2)
        var thinkingSeq = 0
        val activeThinking = LinkedHashMap<String, ThinkingAccumulator>()
        val toolAccumulators = LinkedHashMap<String, ToolAccumulator>()
        val pendingResponses = LinkedHashMap<String, ToolAccumulator>()
        val callIdByItemId = HashMap<String, String>()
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
        var firstDeltaEmitted = false
        var sawAnyFrame = false
        var sawAnthropicStart = false
        var sawAnthropicTerminal = false
        var sawResponsesStart = false
        var sawResponsesTerminal = false
        var sawAnyChatChoice = false
        var sawChatFinishOrDone = false
        var sawAnyGeminiCandidate = false
        var sawGeminiFinish = false
        var geminiCallSeq = 0

        fun onFirstDelta() {
            firstDeltaEmitted = true
            onFirstDeltaCallback()
        }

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

        fun resolvePendingResponseTool(
            itemId: String?,
            outputIdx: Int?,
            allowSingleFallback: Boolean = true,
        ): ToolAccumulator? {
            if (!itemId.isNullOrBlank()) pendingResponses[itemId]?.let { return it }
            if (outputIdx != null) pendingResponses["idx_$outputIdx"]?.let { return it }
            if (!allowSingleFallback || !itemId.isNullOrBlank() || outputIdx != null) return null
            val unique = pendingResponses.values.distinct()
            return if (unique.size == 1) unique[0] else null
        }
    }

    private fun resolveResponsesToolArgs(itemArgsRaw: String?, pending: ToolAccumulator?): String {
        val itemArgs = itemArgsRaw.orEmpty()
        val itemTrimmed = itemArgs.trim()
        val doneArgsRaw = pending?.doneArgs.orEmpty()
        val doneTrimmed = doneArgsRaw.trim()
        val streamedRaw = pending?.args?.toString().orEmpty()
        val streamedTrimmed = streamedRaw.trim()
        val initArgs = pending?.initialArgs.orEmpty()
        if (itemTrimmed.isNotEmpty() && (itemTrimmed != "{}" || (doneTrimmed.isEmpty() && streamedTrimmed.isEmpty()))) {
            return itemArgs
        }
        if (doneTrimmed.isNotEmpty()) return doneArgsRaw
        if (streamedTrimmed.isNotEmpty()) return streamedRaw
        if (itemTrimmed.isNotEmpty()) return itemArgs
        if (initArgs.trim().isNotEmpty()) return initArgs
        return "{}"
    }

    fun recordChatFinishReason(st: SseParseState, finishReason: String) {
        st.sawChatFinishOrDone = true
        when (finishReason) {
            "content_filter" -> {
                if (st.streamError == null) st.streamError = "Chat Completions stream blocked by content_filter"
                st.explicitStopReason = "error"
            }
            "error" -> {
                if (st.streamError == null) st.streamError = "Chat Completions stream terminated with error"
                st.explicitStopReason = "error"
            }
            "length" -> st.explicitStopReason = "length"
            "tool_calls", "function_call" -> st.explicitStopReason = "tool_use"
            else -> st.explicitStopReason = if (st.toolAccumulators.isNotEmpty() || st.emittedCalls.isNotEmpty()) "tool_use" else "end_turn"
        }
    }

    internal fun recordAnthropicUsage(
        st: SseParseState,
        usage: JsonObject?,
        preservePositive: Boolean = false,
    ) {
        if (usage == null) return
        val reported = st.inTokens != null || st.outTokens != null || st.cacheReadTokens != null || st.cacheWriteTokens != null
        fun guard(next: Int?, prev: Int?): Int? {
            if (next == null) return null
            if (preservePositive && next <= 0 && ((prev ?: 0) > 0 || reported)) return null
            return next
        }
        guard(usage["input_tokens"].intOrNull(), st.inTokens)?.let { st.inTokens = it }
        guard(usage["output_tokens"].intOrNull(), st.outTokens)?.let { st.outTokens = it }
        guard(usage["cache_read_input_tokens"].intOrNull(), st.cacheReadTokens)?.let { st.cacheReadTokens = it }
        guard(usage["cache_creation_input_tokens"].intOrNull(), st.cacheWriteTokens)?.let { st.cacheWriteTokens = it }
    }

    fun recordChatUsage(state: SseParseState, payload: JsonObject) {
        val usage = payload["usage"].objOrNull() ?: return
        val details = usage["prompt_tokens_details"].objOrNull()
        val hits = details?.get("cached_tokens").intOrNull() ?: usage["prompt_cache_hit_tokens"].intOrNull()
        val misses = usage["prompt_cache_miss_tokens"].intOrNull()
        val writes = details?.get("cache_write_tokens").intOrNull()
            ?: usage["cache_write_tokens"].intOrNull()
            ?: usage["prompt_cache_write_tokens"].intOrNull()
        val input = usage["prompt_tokens"].intOrNull() ?: when {
            hits != null && misses != null -> hits + misses
            else -> misses ?: hits
        }
        input?.let { state.inTokens = it }
        usage["completion_tokens"].intOrNull()?.let { state.outTokens = it }
        hits?.let { state.cacheReadTokens = it }
        writes?.let { state.cacheWriteTokens = it }
    }

    private fun recordResponsesUsage(st: SseParseState, resp: JsonObject) {
        val u = resp["usage"].objOrNull() ?: return
        u["input_tokens"].intOrNull()?.let { st.inTokens = it }
        u["output_tokens"].intOrNull()?.let { st.outTokens = it }
        val details = u["input_tokens_details"].objOrNull()
        details?.get("cached_tokens").intOrNull()?.let { st.cacheReadTokens = it }
        details?.get("cache_write_tokens").intOrNull()?.let { st.cacheWriteTokens = it }
    }

    private fun resolveResponsesCallId(
        st: SseParseState,
        item: JsonObject,
        itemId: String,
        outIdx: Int,
        pending: ToolAccumulator?,
    ): String {
        val callId = item["call_id"].strOrNull()?.takeIf { it.isNotBlank() }
            ?: pending?.id?.takeIf { it.isNotBlank() }
            ?: itemId.takeIf { it.isNotEmpty() }?.let { st.callIdByItemId[it] }
            ?: itemId.takeIf { it.isNotEmpty() }
            ?: st.responsesFallbackIds[outIdx]
            ?: "call_$outIdx"
        if (itemId.isNotEmpty()) st.callIdByItemId[itemId] = callId
        st.responsesFallbackIds[outIdx] = callId
        return callId
    }

    private fun extractResponsesError(resp: JsonObject?, payload: JsonObject, fallback: String): String {
        val rErr = resp?.get("error")
        val tErr = payload["error"]
        return rErr.objOrNull()?.get("message").strOrNull()?.takeIf { it.isNotBlank() }
            ?: rErr.strOrNull()?.takeIf { it.isNotBlank() }
            ?: tErr.objOrNull()?.get("message").strOrNull()?.takeIf { it.isNotBlank() }
            ?: tErr.strOrNull()?.takeIf { it.isNotBlank() }
            ?: payload["message"].strOrNull()?.takeIf { it.isNotBlank() }
            ?: fallback
    }

    internal fun processResponsesEvent(st: SseParseState, evType: String, payload: JsonObject) {
        when (evType) {
            "response.created", "response.in_progress" -> st.sawResponsesStart = true
            "response.output_text.delta", "response.refusal.delta" -> st.responseTextCollector.delta(payload)
            "response.reasoning_summary_text.delta", "response.reasoning_text.delta" ->
                payload["delta"].strOrNull()?.let { st.emitThinking(it, trackReasoning = true) }
            "response.output_item.added" -> {
                val item = payload["item"].objOrNull()
                if (item != null && item["type"].strOrNull() == "function_call") {
                    st.onFirstDelta()
                    val itemId = item["id"].strOrNull().orEmpty()
                    val outIdx = payload["output_index"].intOrNull() ?: (st.emittedCalls.size + st.pendingResponses.size)
                    val callId = item["call_id"].strOrNull()?.takeIf { it.isNotBlank() } ?: itemId.ifBlank { "call_$outIdx" }
                    if (itemId.isNotEmpty()) st.callIdByItemId[itemId] = callId
                    val keys = listOf(itemId, "idx_$outIdx").filter { it.isNotBlank() }
                    val acc = ToolAccumulator(
                        id = callId,
                        name = item["name"].strOrNull().orEmpty(),
                        initialArgs = item["arguments"].strOrNull().orEmpty(),
                        keys = keys,
                    )
                    keys.forEach { st.pendingResponses[it] = acc }
                }
            }
            "response.function_call_arguments.delta" -> payload["delta"].strOrNull()?.takeIf { it.isNotEmpty() }?.let { d ->
                st.onFirstDelta()
                st.resolvePendingResponseTool(payload["item_id"].strOrNull(), payload["output_index"].intOrNull())?.args?.append(d)
            }
            "response.function_call_arguments.done" -> {
                st.onFirstDelta()
                val pending = st.resolvePendingResponseTool(payload["item_id"].strOrNull(), payload["output_index"].intOrNull())
                val args = payload["arguments"].strOrNull().orEmpty()
                if (pending != null && args.isNotEmpty()) pending.doneArgs = args
            }
            "response.output_item.done" -> {
                val item = payload["item"].objOrNull()
                if (item != null && item["type"].strOrNull() == "message") {
                    st.responseTextCollector.complete(item, payload["output_index"].intOrNull())
                } else if (item != null && item["type"].strOrNull() == "function_call") {
                    st.onFirstDelta()
                    val itemId = item["id"].strOrNull().orEmpty()
                    val rawOutIdx = payload["output_index"].intOrNull()
                    val pending = st.resolvePendingResponseTool(itemId.ifEmpty { null }, rawOutIdx)
                    pending?.keys?.forEach { st.pendingResponses.remove(it) }
                    val outIdx = rawOutIdx ?: st.emittedCalls.size
                    val callId = resolveResponsesCallId(st, item, itemId, outIdx, pending)
                    val rawArgs = resolveResponsesToolArgs(item["arguments"].strOrNull(), pending)
                    st.finalizeCall(callId, item["name"].strOrNull()?.ifBlank { null } ?: pending?.name.orEmpty(), rawArgs, null, "")
                }
            }
            "response.completed", "response.incomplete" -> {
                st.sawResponsesTerminal = true
                val resp = payload["response"].objOrNull() ?: payload
                resp["output"].arrOrNull()?.forEachIndexed { outIdx, el ->
                    val item = el.objOrNull() ?: return@forEachIndexed
                    if (item["type"].strOrNull() == "function_call") {
                        val itemId = item["id"].strOrNull().orEmpty()
                        val pending = st.resolvePendingResponseTool(itemId.ifEmpty { null }, outIdx, allowSingleFallback = false)
                        val cid = resolveResponsesCallId(st, item, itemId, outIdx, pending)
                        if (st.emittedCalls.any { it.id == cid }) return@forEachIndexed
                        pending?.keys?.forEach { st.pendingResponses.remove(it) }
                        val rawArgs = resolveResponsesToolArgs(item["arguments"].strOrNull(), pending)
                        st.finalizeCall(cid, item["name"].strOrNull()?.ifBlank { null } ?: pending?.name.orEmpty(), rawArgs, null, "")
                    } else if (item["type"].strOrNull() == "message") {
                        st.responseTextCollector.complete(item, outIdx)
                    }
                }
                st.pendingResponses.clear()
                recordResponsesUsage(st, resp)
                val status = resp["status"].strOrNull() ?: if (evType == "response.incomplete") "incomplete" else "completed"
                val incompleteReason = resp["incomplete_details"].objOrNull()?.get("reason").strOrNull()
                if (status == "incomplete" && incompleteReason == "content_filter") {
                    if (st.streamError == null) st.streamError = "OpenAI Responses stream blocked by content_filter"
                    st.explicitStopReason = "error"
                } else {
                    st.explicitStopReason = if (status == "incomplete") "length" else if (st.emittedCalls.isNotEmpty()) "tool_use" else "end_turn"
                }
            }
            "response.cancelled" -> {
                st.sawResponsesTerminal = true
                st.pendingResponses.clear()
                val resp = payload["response"].objOrNull() ?: payload
                recordResponsesUsage(st, resp)
                st.streamError = extractResponsesError(resp, payload, "OpenAI Responses stream cancelled")
            }
            "response.failed", "error" -> {
                st.sawResponsesTerminal = true
                st.pendingResponses.clear()
                val resp = payload["response"].objOrNull() ?: payload
                recordResponsesUsage(st, resp)
                st.streamError = extractResponsesError(payload["response"].objOrNull(), payload, "Responses stream error")
            }
        }
    }

    internal fun processGeminiPayload(st: SseParseState, payload: JsonObject) {
        payload["error"]?.takeUnless { it is JsonNull }?.let { e ->
            st.streamError = e.objOrNull()?.get("message").strOrNull()?.takeIf { it.isNotBlank() }
                ?: e.strOrNull()?.takeIf { it.isNotBlank() }
                ?: "Gemini SSE stream error"
            st.sawGeminiFinish = true
            return
        }
        val promptFeedback = payload["promptFeedback"].objOrNull()
        val blockReason = promptFeedback?.get("blockReason").strOrNull()?.trim().orEmpty()
        if (blockReason.isNotEmpty() && blockReason != "BLOCK_REASON_UNSPECIFIED") {
            val blockMsg = promptFeedback?.get("blockReasonMessage").strOrNull()?.trim().orEmpty()
            st.streamError = if (blockMsg.isNotEmpty()) {
                "Gemini prompt blocked ($blockReason): $blockMsg"
            } else {
                "Gemini prompt blocked ($blockReason)"
            }
            st.sawGeminiFinish = true
        }
        val cand = payload["candidates"].arrOrNull()?.firstOrNull().objOrNull()
        if (cand != null) st.sawAnyGeminiCandidate = true
        cand?.get("content").objOrNull()?.get("parts").arrOrNull()?.forEach { rawPart ->
            val part = rawPart.objOrNull() ?: return@forEach
            val partThoughtSig = part["thoughtSignature"].strOrNull()?.takeIf { it.isNotEmpty() }
                ?: part["thought_signature"].strOrNull()?.takeIf { it.isNotEmpty() }
            val fc = part["functionCall"].objOrNull()
            val fcName = fc?.get("name").strOrNull()
            val hasFnCall = fc != null && !fcName.isNullOrBlank()
            if (part["thought"].boolOrNull() == true) {
                part["text"].strOrNull()?.takeIf { it.isNotEmpty() }?.let { txt ->
                    st.emitThinking(txt, trackReasoning = true)
                    st.pendingGeminiThought.append(txt)
                }
                if (partThoughtSig != null) {
                    st.thinkingBlocks.add(
                        PhoneDirectWireClient.AgentThinkingBlock(
                            thinking = st.pendingGeminiThought.toString(),
                            thoughtSignature = partThoughtSig,
                        ),
                    )
                    st.pendingGeminiThought.setLength(0)
                }
            } else {
                part["text"].strOrNull()?.takeIf { it.isNotEmpty() }?.let { txt ->
                    st.pendingGeminiThought.setLength(0)
                    st.emitText(txt)
                }
                if (!hasFnCall && partThoughtSig != null) {
                    st.pendingGeminiThought.setLength(0)
                    st.thinkingBlocks.add(
                        PhoneDirectWireClient.AgentThinkingBlock(
                            thinking = "",
                            thoughtSignature = partThoughtSig,
                        ),
                    )
                }
            }
            if (hasFnCall) {
                st.pendingGeminiThought.setLength(0)
                st.onFirstDelta()
                st.geminiCallSeq += 1
                val callId = fc["id"].strOrNull()?.takeIf { it.isNotBlank() } ?: "gemini_call_${st.geminiCallSeq}"
                val argsObj = fc["args"].objOrNull() ?: buildJsonObject {}
                st.finalizeCall(callId, fcName, argsObj.toString(), argsObj, partThoughtSig.orEmpty())
            }
        }
        val fr = cand?.get("finishReason").strOrNull()?.trim().orEmpty()
        if (fr.isNotEmpty() && fr != "FINISH_REASON_UNSPECIFIED") {
            st.sawGeminiFinish = true
            when (fr) {
                "STOP" -> if (st.streamError == null) {
                    st.explicitStopReason = if (st.emittedCalls.isNotEmpty()) "tool_use" else "end_turn"
                }
                "MAX_TOKENS" -> if (st.streamError == null) {
                    st.explicitStopReason = "length"
                }
                else -> st.streamError = "Gemini stream terminated abnormally ($fr)"
            }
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
