package dev.tanner.osmat.keepalive

import java.net.URLEncoder

/**
 * Endpoint URL normalization and credential/header redaction helpers for [PhoneDirectWireClient].
 * Extracted from [PhoneWireGeminiAndPayloads] to maintain cohesion and stay well below the 800-line gate.
 *
 * Author: Tanner
 */
internal object PhoneWireUrlAndRedaction {

    private val URL_QUERY_SECRET_REGEX =
        Regex("""([?&](?:auth|token|access_token|osmat_token|api_key|apikey|x-goog-api-key|key|password|secret)=)[^&\s)'"]+""", RegexOption.IGNORE_CASE)
    private val URL_USERINFO_SECRET_REGEX =
        Regex("""(https?://|wss?://)[^@\s/]+@""", RegexOption.IGNORE_CASE)
    private val AUTH_SCHEME_TOKEN_REGEX =
        Regex("""\b((?:Bearer|Basic|Token)[ \t]+)[^\s'",;)}\]]+""", RegexOption.IGNORE_CASE)
    private val COOKIE_HEADER_REGEX = Regex(
        """(\b(?:Set-Cookie|Cookie)["']?\s*[:=][ \t]*)(?:[A-Za-z0-9!#$%&'*+\-.^_`|~]+=(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;'"}\]&|]*)|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;'"}\]&|]+)(?:(?:[ \t]*;[ \t]*)+[A-Za-z0-9!#$%&'*+\-.^_`|~]+=(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;'"}\]&|]*))*""",
        RegexOption.IGNORE_CASE,
    )
    private val SENSITIVE_HEADER_KV_REGEX = Regex(
        """(\b(?:Proxy-Authorization|Authorization|x-api-key|x-goog-api-key|api-key|CF-Access-Client-Secret|[A-Za-z0-9_-]*(?:secret|token|key|auth|password)[A-Za-z0-9_-]*)["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic|Token)[ \t]+)?)[^\s,;'"}\]&]+""",
        RegexOption.IGNORE_CASE,
    )
    private val AUTH_SCHEME_VALUE_REGEX = Regex("""^(?:Bearer|Basic|Token)\s+(.+)$""", RegexOption.IGNORE_CASE)

    private val SENSITIVE_HEADER_EXACT = setOf(
        "authorization",
        "proxy-authorization",
        "cookie",
        "set-cookie",
        "x-api-key",
        "x-goog-api-key",
        "api-key",
        "cf-access-client-secret",
    )
    private val SENSITIVE_HEADER_SUBSTRINGS = listOf("secret", "token", "key", "auth", "password")

    private val CLEAN_BASE_GEMINI_GENERATE_REGEX =
        Regex("(?:/v1beta)?/models/[^/]+:(?:streamGenerateContent|generateContent)$", RegexOption.IGNORE_CASE)
    private val CLEAN_BASE_V1BETA_REGEX = Regex("/v1beta(?:/models)?$", RegexOption.IGNORE_CASE)
    private val CLEAN_BASE_V1_REGEX = Regex("/v1(?:/(?:models|chat/completions|responses|messages))?$", RegexOption.IGNORE_CASE)
    private val CLEAN_BASE_ENDPOINT_SUFFIX_REGEX = Regex("/(?:models|chat/completions|responses|messages)$", RegexOption.IGNORE_CASE)
    private val VERSIONED_NON_V1_BASE_REGEX = Regex("[^/]/v(?:[2-9]|[1-9]\\d+)$", RegexOption.IGNORE_CASE)
    private val GEMINI_NAME_PREFIX = Regex("^(?:(?:google|gemini)/)?(?:models/)?", RegexOption.IGNORE_CASE)

    private fun stripQueryFragmentAndTrailingSlashes(rawBaseUrl: String): String =
        rawBaseUrl.trim()
            .substringBefore('#')
            .substringBefore('?')
            .trimEnd('/')

    fun isBareOpenAiBase(rawBaseUrl: String): Boolean =
        stripQueryFragmentAndTrailingSlashes(rawBaseUrl)
            .replace(CLEAN_BASE_ENDPOINT_SUFFIX_REGEX, "")
            .trimEnd('/')
            .endsWith("/openai", ignoreCase = true)

    fun resolveCleanBase(rawBaseUrl: String): String =
        stripQueryFragmentAndTrailingSlashes(rawBaseUrl)
            .replace(CLEAN_BASE_GEMINI_GENERATE_REGEX, "")
            .replace(CLEAN_BASE_V1BETA_REGEX, "")
            .replace(CLEAN_BASE_V1_REGEX, "")
            .replace(CLEAN_BASE_ENDPOINT_SUFFIX_REGEX, "")
            .trimEnd('/')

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
        if (protocol != PhoneDirectWireClient.WireProtocol.GEMINI) {
            val endpointPath = if (VERSIONED_NON_V1_BASE_REGEX.containsMatchIn(trimmedBase)) {
                protocol.endpointPath.removePrefix("/v1")
            } else {
                protocol.endpointPath
            }
            return trimmedBase + endpointPath
        }
        // Keep gateway routes intact, including the first path segment.
        val name = modelId.trim().replaceFirst(GEMINI_NAME_PREFIX, "")
        val encodedModel = URLEncoder.encode(name, "UTF-8").replace("+", "%20")
        return "$trimmedBase/v1beta/models/$encodedModel:streamGenerateContent?alt=sse"
    }

    internal fun isSensitiveHeaderName(headerName: String): Boolean {
        val lower = headerName.trim().lowercase()
        if (lower.isEmpty()) return false
        if (lower in SENSITIVE_HEADER_EXACT) return true
        return SENSITIVE_HEADER_SUBSTRINGS.any { lower.contains(it) }
    }

    private fun redactLiteralSecret(text: String, value: String): String =
        if (value.length >= 6) text.replace(value, "***") else text

    private fun redactSecretValue(text: String, rawValue: String?): String {
        val trimmed = rawValue?.trim().orEmpty()
        if (trimmed.isEmpty()) return text
        val schemeToken = AUTH_SCHEME_VALUE_REGEX.matchEntire(trimmed)?.groupValues?.getOrNull(1)?.trim().orEmpty()
        if (schemeToken.length >= 6) {
            return text.replace(schemeToken, "***")
        }
        return redactLiteralSecret(text, trimmed)
    }

    private fun splitCookieItems(raw: String): List<String> {
        val items = mutableListOf<String>()
        val current = StringBuilder()
        var quote: Char? = null
        var escaped = false
        for (ch in raw) {
            if (escaped) {
                current.append(ch)
                escaped = false
                continue
            }
            if (ch == '\\' && quote != null) {
                current.append(ch)
                escaped = true
                continue
            }
            if (quote != null) {
                current.append(ch)
                if (ch == quote) quote = null
            } else if (ch == '"' || ch == '\'') {
                quote = ch
                current.append(ch)
            } else if (ch == ';') {
                val item = current.toString().trim()
                if (item.isNotEmpty()) items += item
                current.clear()
            } else {
                current.append(ch)
            }
        }
        val tail = current.toString().trim()
        if (tail.isNotEmpty()) items += tail
        return items
    }

    private fun redactCookieHeaderValue(text: String, rawValue: String?, isSetCookie: Boolean): String {
        val trimmed = rawValue?.trim().orEmpty()
        if (trimmed.isEmpty()) return text
        var result = redactLiteralSecret(text, trimmed)
        val items = splitCookieItems(trimmed)
        val itemsToRedact = if (isSetCookie) items.take(1) else items
        for (item in itemsToRedact) {
            result = redactLiteralSecret(result, item)
            val eqIdx = item.indexOf('=')
            if (eqIdx > 0) {
                val value = item.substring(eqIdx + 1).trim()
                result = redactLiteralSecret(result, value)
                if (
                    value.length >= 2 &&
                    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\'')))
                ) {
                    result = redactLiteralSecret(result, value.substring(1, value.length - 1).trim())
                }
            }
        }
        return result
    }

    internal fun redactErrorText(
        rawMessage: String,
        secretToRedact: String?,
        extraHeaders: Map<String, String> = emptyMap(),
    ): String = redactErrorText(rawMessage, listOf(secretToRedact), extraHeaders)

    internal fun redactErrorText(
        rawMessage: String,
        secretsToRedact: Iterable<String?>,
        extraHeaders: Map<String, String> = emptyMap(),
    ): String {
        var redacted = rawMessage
        val uniqueSecrets = secretsToRedact
            .mapNotNull { it?.trim()?.takeIf { s -> s.isNotEmpty() } }
            .distinct()
            .sortedByDescending { it.length }
        for (secret in uniqueSecrets) {
            redacted = redactSecretValue(redacted, secret)
        }
        for ((k, v) in extraHeaders) {
            val lower = k.trim().lowercase()
            if (!isSensitiveHeaderName(lower)) continue
            redacted = when (lower) {
                "cookie" -> redactCookieHeaderValue(redacted, v, isSetCookie = false)
                "set-cookie" -> redactCookieHeaderValue(redacted, v, isSetCookie = true)
                else -> redactSecretValue(redacted, v)
            }
        }
        return redacted
            .replace(URL_QUERY_SECRET_REGEX, "$1***")
            .replace(URL_USERINFO_SECRET_REGEX, "$1***@")
            .replace(AUTH_SCHEME_TOKEN_REGEX, "$1***")
            .replace(COOKIE_HEADER_REGEX, "$1***")
            .replace(SENSITIVE_HEADER_KV_REGEX, "$1***")
    }
}
