package dev.tanner.osmat.keepalive

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import java.io.IOException
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URI
import java.net.UnknownHostException

/**
 * Shared safe JSON element extractors, HttpURLConnection 401 recovery, masked-secret detection,
 * and concise sanitized URL/network error helpers across Android Edge clients & loopback routes.
 *
 * Author: Tanner
 */
internal fun JsonElement?.strOrNull(): String? = (this as? JsonPrimitive)?.contentOrNull
internal fun JsonElement?.boolOrNull(): Boolean? = (this as? JsonPrimitive)?.booleanOrNull
internal fun JsonElement?.intOrNull(): Int? = (this as? JsonPrimitive)?.intOrNull
internal fun JsonElement?.longOrNull(): Long? = (this as? JsonPrimitive)?.longOrNull
internal fun JsonElement?.objOrNull(): JsonObject? = this as? JsonObject
internal fun JsonElement?.arrOrNull(): JsonArray? = this as? JsonArray

internal fun Json.parseObjectOrNull(raw: String?): JsonObject? {
    val trimmed = raw?.trim().orEmpty()
    if (trimmed.isEmpty()) return null
    return runCatching { parseToJsonElement(trimmed) as? JsonObject }.getOrNull()
}

internal object LoopbackHttpSupport {
    private val MASKED_SECRET_REGEX = Regex("^.{0,8}(\\u2022{4,}|\\*{4,}).{0,8}$")

    /**
     * Detects masked secret placeholders (e.g. "sk-a••••1234", "••••", "****") so callers
     * never overwrite stored secrets or forward masked display values as real credentials.
     */
    fun isMaskedSecretPlaceholder(rawSecret: String?, savedMasked: String = ""): Boolean {
        val trimmed = rawSecret?.trim().orEmpty()
        if (trimmed.isEmpty()) return false
        if (savedMasked.isNotBlank() && trimmed == savedMasked.trim()) return true
        return MASKED_SECRET_REGEX.matches(trimmed)
    }

    /**
     * Reads `conn.responseCode` safely. JDK/Android `HttpURLConnection` throws an `IOException`
     * ("No authentication challenges found" / "Received authentication challenge is null") when
     * an upstream returns HTTP 401 without a `WWW-Authenticate` header (e.g. Magpie / AgentHub / Dovet JSON APIs).
     */
    fun readResponseCodeSafely(conn: HttpURLConnection): Int {
        return try {
            conn.responseCode
        } catch (ioe: IOException) {
            val recovered = runCatching { conn.responseCode }.getOrDefault(-1)
                .takeIf { it in 100..599 }
                ?: conn.getHeaderField(0)
                    ?.split(' ')
                    ?.getOrNull(1)
                    ?.toIntOrNull()
                    ?.takeIf { it in 100..599 }
            when {
                recovered != null -> recovered
                ioe.message.orEmpty().contains("authentication challenge", ignoreCase = true) -> 401
                else -> throw ioe
            }
        }
    }

    /**
     * Strips credentials, query string, and fragment from a URL before including it in user-visible errors.
     */
    fun sanitizeUrlForError(rawUrl: String): String {
        val trimmed = rawUrl.trim()
        val uri = runCatching { URI(trimmed) }.getOrNull()
        val scheme = uri?.scheme?.takeIf { it.isNotBlank() }
        val host = uri?.host?.takeIf { it.isNotBlank() }
        if (scheme != null && host != null) {
            val portPart = if (uri.port > 0) ":${uri.port}" else ""
            val pathPart = uri.rawPath.orEmpty().ifEmpty { "/" }.take(96)
            return "$scheme://$host$portPart$pathPart"
        }

        val withoutQf = trimmed
            .substringBefore('#')
            .substringBefore('?')
            .replace(Regex("[\\x00-\\x1F\\x7F]+"), "")
        val schemeSep = withoutQf.indexOf("://")
        if (schemeSep > 0) {
            val rawScheme = withoutQf.substring(0, schemeSep).trim()
            val afterScheme = withoutQf.substring(schemeSep + 3)
            val pathStart = afterScheme.indexOf('/')
            val rawAuthority = if (pathStart >= 0) afterScheme.substring(0, pathStart) else afterScheme
            val rawPath = if (pathStart >= 0) afterScheme.substring(pathStart) else "/"
            val safeAuthority = rawAuthority.substringAfterLast('@').trim()
            if (rawScheme.isNotEmpty() && safeAuthority.isNotEmpty() && !safeAuthority.contains('@')) {
                val safePath = rawPath.ifEmpty { "/" }.take(96)
                return "$rawScheme://$safeAuthority$safePath".take(120)
            }
            return "<invalid-url>"
        }
        if (withoutQf.isEmpty() || withoutQf.contains('@')) return "<invalid-url>"
        return withoutQf.take(120)
    }

    /**
     * Classifies a transport exception into a structured error code and concise message.
     */
    fun classifyNetworkFailure(err: Exception, targetUrl: String, label: String): Pair<String, String> {
        val safeTarget = sanitizeUrlForError(targetUrl)
        val host = runCatching { URI(targetUrl).host }.getOrNull().orEmpty()
        return when (err) {
            is UnknownHostException ->
                "UPSTREAM_DNS_ERROR" to "${label}域名无法解析（${host.ifEmpty { safeTarget }}），请检查网络或服务地址。"
            is SocketTimeoutException ->
                "UPSTREAM_TIMEOUT" to "${label}请求超时（$safeTarget），请检查网络后重试。"
            is ConnectException ->
                "UPSTREAM_CONNECTION_REFUSED" to "${label}连接被拒绝（$safeTarget），请确认服务在线。"
            else -> {
                val detail = (err.message ?: err.javaClass.simpleName).trim().take(120)
                "UPSTREAM_UNREACHABLE" to "${label}连接失败（$safeTarget）：$detail"
            }
        }
    }
}
