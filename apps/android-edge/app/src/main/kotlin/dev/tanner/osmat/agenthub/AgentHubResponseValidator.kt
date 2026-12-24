package dev.tanner.osmat.agenthub

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Modular HTTP response validator for [AgentHubGatewayClient] JSON and SSE proxy routes.
 * Rejects 2xx HTML interstitials and non-JSON/non-SSE payloads as structured HTTP 502 errors
 * while preserving zero-DOM fast pass-through for valid large JSON responses.
 *
 * Author: Tanner
 */
internal object AgentHubResponseValidator {

    const val ERROR_HTML_INTERSTITIAL = "GATEWAY_HTML_INTERSTITIAL"
    const val ERROR_INVALID_SSE_CONTENT_TYPE = "INVALID_SSE_CONTENT_TYPE"
    const val FAST_PASS_JSON_THRESHOLD_CHARS = 32 * 1024

    fun normalizedMediaType(contentType: String?): String =
        contentType?.substringBefore(';')?.trim()?.lowercase().orEmpty()

    fun isHtmlContentType(contentType: String?): Boolean {
        val mediaType = normalizedMediaType(contentType)
        return mediaType == "text/html" || mediaType == "application/xhtml+xml"
    }

    fun isJsonContentType(contentType: String?): Boolean {
        val mediaType = normalizedMediaType(contentType)
        return mediaType.contains("json") && !isHtmlContentType(contentType)
    }

    fun isSseContentType(contentType: String?): Boolean =
        normalizedMediaType(contentType) == "text/event-stream"

    fun validateJsonResponse(
        statusCode: Int,
        rawBody: String,
        contentType: String?,
        json: Json,
    ): AgentHubGatewayClient.GatewayCallResult {
        if (statusCode !in 200..299) {
            return AgentHubGatewayClient.GatewayCallResult(
                ok = false,
                status = statusCode,
                bodyJson = wrapJsonOrError(
                    raw = rawBody,
                    ok = false,
                    fallbackCode = "HTTP_$statusCode",
                    contentType = contentType,
                    json = json,
                ),
            )
        }
        val trimmed = rawBody.trim()
        if (statusCode == 204 && trimmed.isEmpty() && !isHtmlContentType(contentType)) {
            return AgentHubGatewayClient.GatewayCallResult(
                ok = true,
                status = statusCode,
                bodyJson = """{"ok":true}""",
            )
        }
        val acceptedJson = accept2xxJsonOrNull(trimmed, contentType, json)
        if (acceptedJson != null) {
            return AgentHubGatewayClient.GatewayCallResult(
                ok = true,
                status = statusCode,
                bodyJson = acceptedJson,
            )
        }
        return AgentHubGatewayClient.GatewayCallResult(
            ok = false,
            status = 502,
            bodyJson = htmlInterstitialErrorJson(contentType),
        )
    }

    fun wrapJsonOrError(
        raw: String,
        ok: Boolean,
        fallbackCode: String,
        contentType: String? = null,
        json: Json,
    ): String {
        val trimmed = raw.trim()
        val accepted = if (ok) {
            accept2xxJsonOrNull(trimmed, contentType, json)
        } else {
            acceptErrorJsonOrNull(trimmed, contentType, json)
        }
        if (accepted != null) return accepted
        if (ok) return htmlInterstitialErrorJson(contentType)
        return buildJsonObject {
            put("ok", false)
            put("error", fallbackCode)
            if (trimmed.isNotEmpty()) put("message", trimmed.take(500))
        }.toString()
    }

    fun validateSseContentTypeErrorJson(contentType: String?): String? {
        if (isSseContentType(contentType)) return null
        val errorCode = if (isHtmlContentType(contentType)) {
            ERROR_HTML_INTERSTITIAL
        } else {
            ERROR_INVALID_SSE_CONTENT_TYPE
        }
        val mediaType = normalizedMediaType(contentType).ifEmpty { "missing" }
        val message = if (errorCode == ERROR_HTML_INTERSTITIAL) {
            "Upstream AgentHub SSE stream returned HTML ($mediaType) instead of text/event-stream."
        } else {
            "Upstream AgentHub SSE stream returned unexpected Content-Type ($mediaType) instead of text/event-stream."
        }
        return buildJsonObject {
            put("ok", false)
            put("error", errorCode)
            put("code", errorCode)
            put("message", message)
        }.toString()
    }

    private fun accept2xxJsonOrNull(trimmed: String, contentType: String?, json: Json): String? {
        if (isHtmlContentType(contentType)) return null
        if (!looksJsonContainer(trimmed)) return null
        // Fast zero-DOM pass-through for large responses (e.g. /hello with 1000+ sessions or
        // multi-MB history/snapshot payloads) and explicit application/json 2xx replies so Android's
        // bounded JVM heap never OOM/ANRs re-serializing millions of JsonElement AST nodes.
        if (isJsonContentType(contentType) || trimmed.length > FAST_PASS_JSON_THRESHOLD_CHARS) {
            return trimmed
        }
        return if (runCatching { json.parseToJsonElement(trimmed) }.isSuccess) trimmed else null
    }

    private fun acceptErrorJsonOrNull(trimmed: String, contentType: String?, json: Json): String? {
        if (isHtmlContentType(contentType)) return null
        if (!looksJsonContainer(trimmed)) return null
        if (trimmed.length > FAST_PASS_JSON_THRESHOLD_CHARS) return trimmed
        return if (runCatching { json.parseToJsonElement(trimmed) }.isSuccess) trimmed else null
    }

    private fun looksJsonContainer(trimmed: String): Boolean =
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
            (trimmed.startsWith("[") && trimmed.endsWith("]"))

    private fun htmlInterstitialErrorJson(contentType: String?): String {
        val mediaType = normalizedMediaType(contentType).ifEmpty { "unknown" }
        return buildJsonObject {
            put("ok", false)
            put("error", ERROR_HTML_INTERSTITIAL)
            put("code", ERROR_HTML_INTERSTITIAL)
            put("message", "Upstream AgentHub gateway returned non-JSON/HTML response ($mediaType) on HTTP 2xx.")
        }.toString()
    }
}
