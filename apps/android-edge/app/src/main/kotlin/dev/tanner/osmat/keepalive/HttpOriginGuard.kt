package dev.tanner.osmat.keepalive

import java.net.URI
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Locale

/**
 * Cookie-free localhost origin, DNS-rebinding, cross-port Fetch Metadata, and constant-time
 * loopback token guard for [LoopbackControlServer].
 *
 * Author: Tanner
 */
class HttpOriginGuard {

    fun isCrossSiteMutationBlocked(method: String, secFetchSiteHeader: String?): Boolean =
        Companion.isCrossSiteMutationBlocked(method, secFetchSiteHeader)

    fun sanitizeHeaders(rawHeaders: Map<String, String>): Map<String, String> =
        Companion.sanitizeHeaders(rawHeaders)

    companion object {
        private val SAFE_READ_METHODS = setOf("GET", "HEAD", "OPTIONS")
        private val ALLOWED_FETCH_SITES = setOf("same-origin", "none")
        private val EMBEDDED_URL_CREDS_REGEX = Regex("^([a-zA-Z][a-zA-Z0-9+.-]*://)[^@\\s/?#]+@")
        private val SCHEMELESS_USERINFO_REGEX = Regex("^[^@\\s/?#]+@")

        fun hasEmbeddedUrlCredentials(rawUrl: String?): Boolean {
            val clean = rawUrl?.replace("\r", "")?.replace("\n", "")?.trim().orEmpty()
            if (clean.isEmpty()) return false
            val candidate = if (Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://").containsMatchIn(clean)) clean else "https://$clean"
            val uri = runCatching { URI(candidate) }.getOrNull()
            if (uri != null && !uri.host.isNullOrBlank()) {
                return !uri.userInfo.isNullOrEmpty() || !uri.rawUserInfo.isNullOrEmpty()
            }
            return EMBEDDED_URL_CREDS_REGEX.containsMatchIn(clean) || SCHEMELESS_USERINFO_REGEX.containsMatchIn(clean)
        }

        fun stripEmbeddedUrlCredentials(rawUrl: String): String {
            val clean = rawUrl.replace("\r", "").replace("\n", "").trim()
            if (clean.isEmpty()) return ""
            val uri = runCatching { URI(clean) }.getOrNull()
            if (uri != null && (!uri.rawUserInfo.isNullOrEmpty() || !uri.userInfo.isNullOrEmpty()) && !uri.scheme.isNullOrBlank() && !uri.host.isNullOrBlank()) {
                val portPart = if (uri.port > 0) ":${uri.port}" else ""
                val pathPart = uri.rawPath.orEmpty().trimEnd('/')
                val queryPart = uri.rawQuery?.let { "?$it" }.orEmpty()
                val fragPart = uri.rawFragment?.let { "#$it" }.orEmpty()
                return "${uri.scheme}://${uri.host}$portPart$pathPart$queryPart$fragPart"
            }
            if (EMBEDDED_URL_CREDS_REGEX.containsMatchIn(clean)) {
                return EMBEDDED_URL_CREDS_REGEX.replaceFirst(clean, "$1")
            }
            if (SCHEMELESS_USERINFO_REGEX.containsMatchIn(clean)) {
                return SCHEMELESS_USERINFO_REGEX.replaceFirst(clean, "")
            }
            return clean
        }

        fun isHostAllowed(hostHeader: String?, boundPort: Int): Boolean {
            if (hostHeader == null) return true
            val normalized = hostHeader.trim().lowercase(Locale.US)
            if (normalized.isEmpty()) return false
            return normalized == "127.0.0.1:$boundPort" || normalized == "localhost:$boundPort"
        }

        fun isOriginAllowed(originHeader: String?, boundPort: Int): Boolean {
            if (originHeader == null) return true
            val normalized = originHeader.trim().lowercase(Locale.US)
            if (normalized.isEmpty()) return false
            return normalized == "http://127.0.0.1:$boundPort" || normalized == "http://localhost:$boundPort"
        }

        fun isApiProtectedRoute(path: String): Boolean =
            (path == "/v1" || path.startsWith("/v1/") || path == "/v3" || path.startsWith("/v3/")) &&
                path != "/v1/health"

        fun isSecFetchSiteAllowed(path: String, secFetchSiteHeader: String?): Boolean {
            if (secFetchSiteHeader == null || !isApiProtectedRoute(path)) return true
            val fetchSite = secFetchSiteHeader.trim().lowercase(Locale.US)
            return fetchSite in ALLOWED_FETCH_SITES
        }

        fun isCrossSiteMutationBlocked(method: String, secFetchSiteHeader: String?): Boolean {
            val normalizedMethod = method.trim().uppercase(Locale.US)
            if (normalizedMethod in SAFE_READ_METHODS) {
                return false
            }
            val fetchSite = secFetchSiteHeader?.trim()?.lowercase(Locale.US) ?: return false
            return fetchSite !in ALLOWED_FETCH_SITES
        }

        fun isLoopbackTokenValid(
            expectedToken: String?,
            headerToken: String?,
            queryToken: String?,
        ): Boolean {
            if (expectedToken.isNullOrEmpty()) return true
            val candidate = headerToken?.trim()?.takeIf { it.isNotEmpty() }
                ?: queryToken?.trim()?.takeIf { it.isNotEmpty() }
                ?: return false
            return MessageDigest.isEqual(
                expectedToken.toByteArray(StandardCharsets.UTF_8),
                candidate.toByteArray(StandardCharsets.UTF_8),
            )
        }

        fun isSameOrigin(urlA: String?, urlB: String?): Boolean {
            val a = parseOriginTuple(urlA) ?: return false
            val b = parseOriginTuple(urlB) ?: return false
            return a == b
        }

        fun extractNormalizedOrigin(rawUrl: String?): String {
            val (scheme, host, port) = parseOriginTuple(rawUrl) ?: return ""
            val defaultPort = if (scheme == "https") 443 else 80
            val formattedHost = if (":" in host) "[$host]" else host
            return if (port == defaultPort) "$scheme://$formattedHost" else "$scheme://$formattedHost:$port"
        }

        private fun parseOriginTuple(rawUrl: String?): Triple<String, String, Int>? {
            val trimmed = rawUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
            val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
            if (scheme != "http" && scheme != "https") return null
            val host = uri.host?.lowercase(Locale.US)?.trim('[', ']')?.takeIf { it.isNotEmpty() } ?: return null
            val port = when {
                uri.port > 0 -> uri.port
                scheme == "https" -> 443
                else -> 80
            }
            return Triple(scheme, host, port)
        }

        fun sanitizeHeaders(rawHeaders: Map<String, String>): Map<String, String> {
            if (rawHeaders.isEmpty()) return emptyMap()
            val cleaned = LinkedHashMap<String, String>(rawHeaders.size)
            for ((key, value) in rawHeaders) {
                if (!key.trim().equals("cookie", ignoreCase = true)) {
                    cleaned[key] = value
                }
            }
            return cleaned
        }
    }
}
