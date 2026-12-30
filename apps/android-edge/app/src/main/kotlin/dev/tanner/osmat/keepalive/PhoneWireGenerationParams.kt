package dev.tanner.osmat.keepalive

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

/**
 * Modular generation parameter normalization, HTTP validation, and per-protocol
 * wire payload resolvers mirroring `packages/plugins/src/wire-generation-params.ts`
 * and `packages/protocol/src/m1.ts`.
 *
 * Author: Tanner
 */
@Serializable
data class WireGenerationParams(
    val temperature: Double? = null,
    val topP: Double? = null,
    val maxOutputTokens: Int? = null,
)

internal object PhoneWireGenerationParams {

    const val TEMPERATURE_MIN: Double = 0.0
    const val TEMPERATURE_MAX: Double = 2.0
    const val TOP_P_MIN: Double = 0.0
    const val TOP_P_MAX: Double = 1.0
    const val MAX_OUTPUT_TOKENS_MIN: Int = 1
    private const val DEFAULT_ANTHROPIC_MODEL_MAX_OUT: Int = 64_000
    private const val DEFAULT_ANTHROPIC_REQUESTED_MAX: Int = 8_192

    private val OPENAI_REASONING_MODEL_REGEX =
        Regex("^(?:o[134](?:$|[-._])|gpt-5)", RegexOption.IGNORE_CASE)

    sealed interface ParseResult {
        data class Ok(val hasField: Boolean, val value: WireGenerationParams?) : ParseResult
        data class Invalid(val field: String, val message: String) : ParseResult
    }

    data class AnthropicGenerationFields(
        val maxTokens: Int,
        val enableThinking: Boolean,
        val budgetTokens: Int,
        val temperature: Double?,
        val topP: Double?,
    )

    data class OpenAiResponsesGenerationFields(
        val maxOutputTokens: Int?,
        val temperature: Double?,
        val topP: Double?,
    )

    data class OpenAiCompletionsGenerationFields(
        val maxCompletionTokens: Int?,
        val maxTokens: Int?,
        val temperature: Double?,
        val topP: Double?,
    )

    fun isOpenAiReasoningModel(modelId: String): Boolean =
        OPENAI_REASONING_MODEL_REGEX.containsMatchIn(PhoneWireGeminiAndPayloads.stripProviderPrefix(modelId))

    fun validTemperature(raw: Double?): Double? =
        raw?.takeIf { it.isFinite() && it in TEMPERATURE_MIN..TEMPERATURE_MAX }

    fun validTopP(raw: Double?): Double? =
        raw?.takeIf { it.isFinite() && it in TOP_P_MIN..TOP_P_MAX }

    fun validMaxOutputTokens(raw: Int?): Int? =
        raw?.takeIf { it >= MAX_OUTPUT_TOKENS_MIN }

    fun normalize(raw: WireGenerationParams?): WireGenerationParams? {
        if (raw == null) return null
        val temp = validTemperature(raw.temperature)
        val topP = validTopP(raw.topP)
        val maxOut = validMaxOutputTokens(raw.maxOutputTokens)
        return if (temp != null || topP != null || maxOut != null) {
            WireGenerationParams(temperature = temp, topP = topP, maxOutputTokens = maxOut)
        } else {
            null
        }
    }

    fun resolveEffective(vararg layers: WireGenerationParams?): WireGenerationParams? {
        var temp: Double? = null
        var topP: Double? = null
        var maxOut: Int? = null
        for (layer in layers) {
            val clean = normalize(layer) ?: continue
            if (temp == null && clean.temperature != null) temp = clean.temperature
            if (topP == null && clean.topP != null) topP = clean.topP
            if (maxOut == null && clean.maxOutputTokens != null) maxOut = clean.maxOutputTokens
        }
        return if (temp != null || topP != null || maxOut != null) {
            WireGenerationParams(temperature = temp, topP = topP, maxOutputTokens = maxOut)
        } else {
            null
        }
    }

    fun toJson(params: WireGenerationParams): JsonObject = buildJsonObject {
        validTemperature(params.temperature)?.let { put("temperature", it) }
        validTopP(params.topP)?.let { put("topP", it) }
        validMaxOutputTokens(params.maxOutputTokens)?.let { put("maxOutputTokens", it) }
    }

    private fun parseFiniteDouble(el: JsonElement): Double? {
        val prim = el as? JsonPrimitive ?: return null
        if (prim.isString) return null
        return prim.doubleOrNull?.takeIf(Double::isFinite)
    }

    private fun parseStrictInt(el: JsonElement): Int? {
        val prim = el as? JsonPrimitive ?: return null
        if (prim.isString) return null
        val asInt = prim.intOrNull
        if (asInt != null) return asInt
        val asDouble = prim.doubleOrNull?.takeIf(Double::isFinite) ?: return null
        val truncated = asDouble.toInt()
        return if (asDouble == truncated.toDouble()) truncated else null
    }

    fun validateJsonElement(raw: JsonElement?): ParseResult {
        if (raw == null || raw is JsonNull) return ParseResult.Ok(hasField = true, value = null)
        val obj = raw as? JsonObject ?: return ParseResult.Invalid(
            field = "generationParams",
            message = "generationParams must be a plain object.",
        )
        var temp: Double? = null
        val rawTemp = obj["temperature"]
        if (rawTemp != null && rawTemp !is JsonNull) {
            val parsed = parseFiniteDouble(rawTemp)
            if (parsed == null || parsed !in TEMPERATURE_MIN..TEMPERATURE_MAX) {
                return ParseResult.Invalid(
                    field = "generationParams.temperature",
                    message = "temperature must be a finite number between 0 and 2.",
                )
            }
            temp = parsed
        }
        var topP: Double? = null
        val rawTopP = obj["topP"]
        if (rawTopP != null && rawTopP !is JsonNull) {
            val parsed = parseFiniteDouble(rawTopP)
            if (parsed == null || parsed !in TOP_P_MIN..TOP_P_MAX) {
                return ParseResult.Invalid(
                    field = "generationParams.topP",
                    message = "topP must be a finite number between 0 and 1.",
                )
            }
            topP = parsed
        }
        var maxOut: Int? = null
        val rawMaxOut = obj["maxOutputTokens"]
        if (rawMaxOut != null && rawMaxOut !is JsonNull) {
            val parsed = parseStrictInt(rawMaxOut)
            if (parsed == null || parsed < MAX_OUTPUT_TOKENS_MIN) {
                return ParseResult.Invalid(
                    field = "generationParams.maxOutputTokens",
                    message = "maxOutputTokens must be a positive integer (>= 1).",
                )
            }
            maxOut = parsed
        }
        val value = if (temp != null || topP != null || maxOut != null) {
            WireGenerationParams(temperature = temp, topP = topP, maxOutputTokens = maxOut)
        } else {
            null
        }
        return ParseResult.Ok(hasField = true, value = value)
    }

    fun parseFromBody(body: JsonObject, key: String = "generationParams"): ParseResult {
        if (key !in body) return ParseResult.Ok(hasField = false, value = null)
        return validateJsonElement(body[key])
    }

    fun extractTopLevel(body: JsonObject): WireGenerationParams? {
        val temp = body["temperature"]?.let(::parseFiniteDouble)?.let(::validTemperature)
        val topP = body["topP"]?.let(::parseFiniteDouble)?.let(::validTopP)
        val maxOut = body["maxOutputTokens"]?.let(::parseStrictInt)?.let(::validMaxOutputTokens)
        return normalize(WireGenerationParams(temperature = temp, topP = topP, maxOutputTokens = maxOut))
    }

    fun parseModelMaxOutputTokens(body: JsonObject): Int? =
        body["modelMaxOutputTokens"]?.let(::parseStrictInt)?.takeIf { it > 0 }

    fun invalidParamsErrorJson(err: ParseResult.Invalid): String = buildJsonObject {
        put("ok", false)
        put("error", "invalid_generation_params")
        put("field", err.field)
        put("message", err.message)
    }.toString()

    fun parseOrRespond(
        body: JsonObject,
        respond: (Int, String) -> Unit,
        key: String = "generationParams",
    ): ParseResult.Ok? = when (val res = parseFromBody(body, key)) {
        is ParseResult.Ok -> res
        is ParseResult.Invalid -> {
            respond(400, invalidParamsErrorJson(res))
            null
        }
    }

    fun resolveForRun(
        hasExplicit: Boolean,
        explicit: WireGenerationParams?,
        session: WireGenerationParams?,
    ): WireGenerationParams? = normalize(if (hasExplicit) explicit else session)

    private fun clampMaxOutputTokens(requested: Int?, modelMaxOut: Int?): Int? {
        if (requested == null || requested <= 0) return null
        return if (modelMaxOut != null && modelMaxOut > 0) minOf(requested, modelMaxOut) else requested
    }

    fun resolveAnthropicFields(
        req: PhoneDirectWireClient.AgentWireRequest,
        enableThinking: Boolean,
        budgetTokens: Int,
    ): AnthropicGenerationFields {
        val temp = validTemperature(req.temperature)
        val topP = validTopP(req.topP)
        val requestedParam = validMaxOutputTokens(req.maxOutputTokens)
        val modelMaxOut = req.modelMaxOutputTokens?.takeIf { it > 0 } ?: DEFAULT_ANTHROPIC_MODEL_MAX_OUT
        val requestedMax = requestedParam ?: minOf(modelMaxOut, DEFAULT_ANTHROPIC_REQUESTED_MAX)
        var effectiveThinking = enableThinking
        var effectiveBudget = budgetTokens
        var safeMaxTokens = minOf(requestedMax, modelMaxOut)
        if (effectiveThinking) {
            safeMaxTokens = minOf(maxOf(safeMaxTokens, effectiveBudget + 4096), modelMaxOut)
            if (safeMaxTokens <= 1024) {
                effectiveThinking = false
            } else if (effectiveBudget >= safeMaxTokens) {
                effectiveBudget = maxOf(1024, safeMaxTokens - 1024)
            }
        }
        return AnthropicGenerationFields(
            maxTokens = safeMaxTokens,
            enableThinking = effectiveThinking,
            budgetTokens = effectiveBudget,
            temperature = if (!effectiveThinking) temp else null,
            topP = if (!effectiveThinking) topP else null,
        )
    }

    fun resolveOpenAiResponsesFields(
        req: PhoneDirectWireClient.AgentWireRequest,
    ): OpenAiResponsesGenerationFields {
        val modelMaxOut = req.modelMaxOutputTokens?.takeIf { it > 0 }
        val maxOut = clampMaxOutputTokens(validMaxOutputTokens(req.maxOutputTokens), modelMaxOut)
        val isReasoning = isOpenAiReasoningModel(req.modelId)
        return OpenAiResponsesGenerationFields(
            maxOutputTokens = maxOut,
            temperature = if (!isReasoning) validTemperature(req.temperature) else null,
            topP = if (!isReasoning) validTopP(req.topP) else null,
        )
    }

    fun resolveOpenAiCompletionsFields(
        req: PhoneDirectWireClient.AgentWireRequest,
    ): OpenAiCompletionsGenerationFields {
        val modelMaxOut = req.modelMaxOutputTokens?.takeIf { it > 0 }
        val maxOut = clampMaxOutputTokens(validMaxOutputTokens(req.maxOutputTokens), modelMaxOut)
        val isReasoning = isOpenAiReasoningModel(req.modelId)
        return OpenAiCompletionsGenerationFields(
            maxCompletionTokens = if (isReasoning) maxOut else null,
            maxTokens = if (!isReasoning) maxOut else null,
            temperature = if (!isReasoning) validTemperature(req.temperature) else null,
            topP = if (!isReasoning) validTopP(req.topP) else null,
        )
    }

    fun resolveGeminiGenerationConfig(
        req: PhoneDirectWireClient.AgentWireRequest,
        thinkingBudget: Int,
    ): JsonObject? {
        val temp = validTemperature(req.temperature)
        val topP = validTopP(req.topP)
        val requestedParam = validMaxOutputTokens(req.maxOutputTokens)
        val modelMaxOut = req.modelMaxOutputTokens?.takeIf { it > 0 }
        val config = buildJsonObject {
            if (thinkingBudget > 0) {
                val requestedMax = requestedParam ?: 4096
                var maxOut = maxOf(requestedMax, thinkingBudget + 4096)
                if (modelMaxOut != null) maxOut = minOf(maxOut, modelMaxOut)
                put("maxOutputTokens", maxOut)
                if (maxOut > 1024) {
                    val cappedBudget = if (thinkingBudget >= maxOut) maxOf(512, maxOut - 1024) else thinkingBudget
                    put(
                        "thinkingConfig",
                        buildJsonObject {
                            put("includeThoughts", true)
                            put("thinkingBudget", cappedBudget)
                        },
                    )
                }
            } else {
                clampMaxOutputTokens(requestedParam, modelMaxOut)?.let { put("maxOutputTokens", it) }
            }
            temp?.let { put("temperature", it) }
            topP?.let { put("topP", it) }
        }
        return config.takeIf { it.isNotEmpty() }
    }
}
