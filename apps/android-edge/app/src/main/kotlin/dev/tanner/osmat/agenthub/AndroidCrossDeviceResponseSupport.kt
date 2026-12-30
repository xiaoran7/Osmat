package dev.tanner.osmat.agenthub

import dev.tanner.osmat.keepalive.parseObjectOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Pure gateway error normalization and JSON-safe bounded response serialization helpers
 * shared by [AndroidCrossDevicePcClient].
 *
 * Author: Tanner
 */
internal object AndroidCrossDeviceResponseSupport {

    const val MAX_PAYLOAD_CHARS = 12_000

    data class GatewayErrorFields(
        val status: Int,
        val code: String,
        val error: String,
        val message: String,
    )

    fun extractGatewayError(
        json: Json,
        res: AgentHubGatewayClient.GatewayCallResult,
        defaultMessage: String,
        codeOverride: String? = null,
        errorOverride: String? = null,
        fallbackCode: String? = null,
    ): GatewayErrorFields {
        val parsed = json.parseObjectOrNull(res.bodyJson)
        val parsedCode = parsed?.get("code").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
        val parsedError = parsed?.get("error").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
        val resolvedCode = codeOverride?.trim()?.takeIf { it.isNotEmpty() }
            ?: parsedCode
            ?: parsedError?.takeIf { fallbackCode == null || it != "HTTP_${res.status}" }
            ?: fallbackCode
            ?: "HTTP_${res.status}"
        val resolvedError = errorOverride?.trim()?.takeIf { it.isNotEmpty() }
            ?: parsedError
            ?: resolvedCode
        val resolvedMessage = parsed?.get("message").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: defaultMessage
        return GatewayErrorFields(
            status = res.status,
            code = resolvedCode,
            error = resolvedError,
            message = resolvedMessage,
        )
    }

    fun normalizeGatewayError(
        json: Json,
        res: AgentHubGatewayClient.GatewayCallResult,
        defaultMessage: String,
        codeOverride: String? = null,
        errorOverride: String? = null,
        fallbackCode: String? = null,
    ): String {
        val err = extractGatewayError(json, res, defaultMessage, codeOverride, errorOverride, fallbackCode)

        fun buildPayload(message: String): String = buildJsonObject {
            put("ok", false)
            put("status", err.status)
            put("code", err.code)
            put("error", err.error)
            put("message", message)
        }.toString()

        val initial = buildPayload(err.message)
        if (initial.length <= MAX_PAYLOAD_CHARS) return initial
        val budget = (MAX_PAYLOAD_CHARS - buildPayload("").length).coerceAtLeast(0)
        var trimmed = trimTrailingHighSurrogate(err.message.take(budget))
        var candidate = buildPayload(trimmed)
        while (candidate.length > MAX_PAYLOAD_CHARS && trimmed.isNotEmpty()) {
            val excess = candidate.length - MAX_PAYLOAD_CHARS
            trimmed = trimTrailingHighSurrogate(trimmed.dropLast(maxOf(1, excess)))
            candidate = buildPayload(trimmed)
        }
        return if (candidate.length <= MAX_PAYLOAD_CHARS) {
            candidate
        } else {
            buildJsonObject {
                put("ok", false)
                put("status", err.status)
                put("code", trimTrailingHighSurrogate(err.code.take(256)))
                put("error", trimTrailingHighSurrogate(err.error.take(256)))
                put("message", trimTrailingHighSurrogate(err.message.take(1_000)))
            }.toString()
        }
    }

    fun gatewayErrorResult(
        json: Json,
        res: AgentHubGatewayClient.GatewayCallResult,
        defaultMessage: String,
        codeOverride: String? = null,
        fallbackCode: String? = null,
        httpStatus: Int = res.status,
    ): AndroidCrossDevicePcClient.PcToolExecutionResult = AndroidCrossDevicePcClient.PcToolExecutionResult(
        ok = false,
        bodyJson = normalizeGatewayError(
            json = json,
            res = res,
            defaultMessage = defaultMessage,
            codeOverride = codeOverride,
            fallbackCode = fallbackCode,
        ),
        httpStatus = httpStatus,
        retryAfter = res.retryAfter,
    )

    fun extractGatewayWarning(json: Json, res: AgentHubGatewayClient.GatewayCallResult): String {
        val parsed = json.parseObjectOrNull(res.bodyJson)
        val raw = parsed?.get("message").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: parsed?.get("code").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: parsed?.get("error").asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: "HTTP_${res.status}"
        return raw.take(500)
    }

    fun serializeBoundedSystemStatus(
        json: Json,
        rawBody: String,
        maxChars: Int = MAX_PAYLOAD_CHARS,
    ): String {
        val unwrapped = runCatching {
            val root = json.parseToJsonElement(rawBody).asJsonObjectOrNull() ?: return@runCatching null
            root["system"].asJsonObjectOrNull()
                ?: root["snapshot"].asJsonObjectOrNull()
                ?: root
        }.getOrNull()

        if (unwrapped == null) {
            return buildBoundedRawJsonObject(rawBody, maxChars)
        }
        val full = unwrapped.toString()
        if (full.length <= maxChars) return full
        return buildBoundedJsonObject(unwrapped, full.length, maxChars)
    }

    private fun buildBoundedJsonObject(
        source: JsonObject,
        originalChars: Int,
        maxChars: Int,
    ): String {
        val kept = LinkedHashMap<String, JsonElement>()
        kept["truncated"] = JsonPrimitive(true)
        kept["originalChars"] = JsonPrimitive(originalChars)

        fun render(map: Map<String, JsonElement>): String = JsonObject(map).toString()

        var current = render(kept)
        if (current.length > maxChars) {
            return buildJsonObject { put("truncated", true) }.toString()
        }

        for ((key, value) in source) {
            if (key == "truncated" || key == "originalChars") continue
            val candidateMap = LinkedHashMap(kept)
            candidateMap[key] = value
            val candidate = render(candidateMap)
            if (candidate.length <= maxChars) {
                kept[key] = value
                current = candidate
                continue
            }
            if (value is JsonPrimitive && value.isString) {
                val emptyMap = LinkedHashMap(kept)
                emptyMap[key] = JsonPrimitive("")
                val overhead = render(emptyMap).length
                val remaining = maxChars - overhead
                if (remaining > 0) {
                    var preview = trimTrailingHighSurrogate(value.content.take(remaining))
                    candidateMap[key] = JsonPrimitive(preview)
                    var bounded = render(candidateMap)
                    while (bounded.length > maxChars && preview.isNotEmpty()) {
                        val excess = bounded.length - maxChars
                        preview = trimTrailingHighSurrogate(preview.dropLast(maxOf(1, excess)))
                        candidateMap[key] = JsonPrimitive(preview)
                        bounded = render(candidateMap)
                    }
                    if (bounded.length <= maxChars && preview.isNotEmpty()) {
                        kept[key] = JsonPrimitive(preview)
                        current = bounded
                    }
                }
            }
        }
        return current
    }

    private fun buildBoundedRawJsonObject(rawBody: String, maxChars: Int): String {
        fun build(rawPreview: String, truncated: Boolean): String = buildJsonObject {
            put("raw", rawPreview)
            if (truncated) {
                put("truncated", true)
                put("originalChars", rawBody.length)
            }
        }.toString()

        val initial = build(rawBody, truncated = false)
        if (initial.length <= maxChars) return initial
        val budget = (maxChars - build("", truncated = true).length).coerceAtLeast(0)
        var preview = trimTrailingHighSurrogate(rawBody.take(budget))
        var candidate = build(preview, truncated = true)
        while (candidate.length > maxChars && preview.isNotEmpty()) {
            val excess = candidate.length - maxChars
            preview = trimTrailingHighSurrogate(preview.dropLast(maxOf(1, excess)))
            candidate = build(preview, truncated = true)
        }
        return if (candidate.length <= maxChars) {
            candidate
        } else {
            buildJsonObject {
                put("truncated", true)
                put("originalChars", rawBody.length)
            }.toString()
        }
    }

    private fun trimTrailingHighSurrogate(value: String): String =
        if (value.isNotEmpty() && value.last().isHighSurrogate()) value.dropLast(1) else value
}
