package dev.tanner.osmat.keepalive

import java.net.URI
import java.util.Locale

/**
 * Pure-Kotlin WebView origin, token-boot URL, race-recovery, and cross-origin subframe
 * security policy for `MainActivity`.
 *
 * Author: Tanner
 */
internal object WebViewSecurityPolicy {

    private val SUBFRAME_FETCH_DESTS = setOf(
        "iframe",
        "frame",
        "fencedframe",
        "embed",
        "object",
        "document",
    )

    data class InterceptedAssetMeta(
        val mimeType: String,
        val encoding: String?,
        val headers: Map<String, String>,
    )

    fun buildLoopbackBootUrl(
        loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST,
        boundPort: Int,
        loopbackToken: String?,
    ): String {
        val base = "http://$loopbackHost:$boundPort/index.html"
        return if (!loopbackToken.isNullOrBlank()) "$base?osmat_token=${loopbackToken.trim()}" else base
    }

    fun isTrustedAssetPath(scheme: String?, path: String?): Boolean {
        if (!scheme.equals("file", ignoreCase = true)) return false
        val raw = path ?: return false
        if ('\\' in raw || '\u0000' in raw || !raw.startsWith("/android_asset/web/")) return false
        for (seg in raw.split('/')) {
            if (seg == "." || seg == "..") return false
            if ('%' in seg) {
                val decoded = runCatching { LoopbackHttpCodec.decodeUrlPath(seg) }.getOrNull() ?: return false
                if (decoded == "." || decoded == ".." || '/' in decoded || '\\' in decoded) return false
            }
        }
        return true
    }

    fun isTrustedBridgeOrigin(
        currentUrl: String?,
        loopbackPort: Int,
        loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST,
    ): Boolean {
        val raw = currentUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        val uri = runCatching { URI(raw) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase(Locale.US).orEmpty()
        if (scheme == "http") {
            val host = uri.host?.lowercase(Locale.US).orEmpty()
            return loopbackPort > 0 && host == loopbackHost && uri.port == loopbackPort
        }
        return isTrustedAssetPath(scheme, uri.rawPath ?: uri.path)
    }

    fun interceptedAssetMeta(relPath: String): InterceptedAssetMeta {
        val mime = when (relPath.substringAfterLast('.', "").lowercase(Locale.US)) {
            "html" -> "text/html"
            "js", "mjs" -> "text/javascript"
            "css" -> "text/css"
            "json", "map" -> "application/json"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "webp" -> "image/webp"
            "jpg", "jpeg" -> "image/jpeg"
            "ico" -> "image/x-icon"
            "woff2" -> "font/woff2"
            "wasm" -> "application/wasm"
            else -> "application/octet-stream"
        }
        val encoding = if (mime.startsWith("text/") || mime == "application/json" || mime == "image/svg+xml") "utf-8" else null
        val headers = buildMap {
            if (relPath.startsWith("assets/") && !relPath.endsWith(".html")) {
                put("Cache-Control", "public, max-age=31536000, immutable")
            } else {
                put("Cache-Control", "no-store")
            }
            put("X-Content-Type-Options", "nosniff")
            put("Referrer-Policy", "no-referrer")
            put("X-Frame-Options", "DENY")
            if (mime == "text/html") {
                put("Content-Security-Policy", "frame-src 'none'; object-src 'none'; base-uri 'self'")
            }
        }
        return InterceptedAssetMeta(mime, encoding, headers)
    }

    /**
     * Fixes the 350ms `initialPageLoaded` race: if the WebView previously loaded asset/inline
     * fallback HTML before `onServiceConnected` delivered `boundPort > 0`, reload onto the real
     * loopback origin with `osmat_token`.
     */
    fun shouldReloadOnServiceConnected(
        boundPort: Int,
        loadedLoopbackPort: Int,
        currentUrl: String?,
        loopbackHost: String = LoopbackControlServer.LOOPBACK_HOST,
    ): Boolean {
        if (boundPort <= 0) return false
        if (loadedLoopbackPort != boundPort) return true
        val expectedPrefix = "http://$loopbackHost:$boundPort/"
        return currentUrl == null || !currentUrl.startsWith(expectedPrefix)
    }

    /**
     * Blocks cross-origin subframes (`<iframe>`, `<frame>`, `<object>`, `<embed>`) and local
     * `file:`/`content:` subresources from inheriting `window.OsmatAndroidBridge`.
     */
    fun shouldBlockSubframeRequest(
        isForMainFrame: Boolean,
        scheme: String?,
        host: String?,
        port: Int,
        path: String?,
        loopbackPort: Int,
        headers: Map<String, String>?,
    ): Boolean {
        if (isForMainFrame) return false
        val normScheme = scheme?.lowercase(Locale.US).orEmpty()
        val normHost = host?.lowercase(Locale.US).orEmpty()
        val normPath = path.orEmpty()

        val isTrustedLoopback = normScheme == "http" &&
            normHost == LoopbackControlServer.LOOPBACK_HOST &&
            port == loopbackPort
        val isTrustedAsset = isTrustedAssetPath(normScheme, normPath)
        if (isTrustedLoopback || isTrustedAsset) return false

        if (normScheme != "http" && normScheme != "https") return true

        val fetchDest = headers?.entries
            ?.firstOrNull { it.key.equals("sec-fetch-dest", ignoreCase = true) }
            ?.value?.trim()?.lowercase(Locale.US)
        if (fetchDest != null) {
            return fetchDest in SUBFRAME_FETCH_DESTS
        }

        val accept = headers?.entries
            ?.firstOrNull { it.key.equals("accept", ignoreCase = true) }
            ?.value?.lowercase(Locale.US).orEmpty()
        return accept.contains("text/html") || accept.contains("application/xhtml+xml")
    }
}
