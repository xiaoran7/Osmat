package dev.tanner.osmat.keepalive

import dev.tanner.osmat.agenthub.AgentHubHttpCancelSupport
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.Proxy
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.security.cert.X509Certificate
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLException
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLSession
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/**
 * Isolated on-device Android web & code-search tools (`OnDeviceWebAndSearchTools.kt`):
 * - SSRF-guarded `web_fetch` (DNS private/CGNAT/fake-ip/ULA checks + IP pinning + Proxy.NO_PROXY + TLS SNI/hostname verification + manual redirect validation + 512 KiB cap)
 * - Zero-config `web_search` via DuckDuckGo HTML extraction
 * - Confined workspace `grep_search` & `delete_file`
 *
 * Author: Tanner
 */
internal object OnDeviceWebAndSearchTools {

    internal data class ValidatedPublicUrl(
        val uri: URI,
        val host: String,
        val addresses: List<InetAddress>,
    )

    internal data class HttpRequestConfig(
        val resolveHost: (String) -> Array<InetAddress> = { InetAddress.getAllByName(it) },
        val openConnection: (URL, Proxy) -> HttpURLConnection = { url, proxy -> url.openConnection(proxy) as HttpURLConnection },
        val baseSslSocketFactory: () -> SSLSocketFactory = { SSLSocketFactory.getDefault() as SSLSocketFactory },
        val baseHostnameVerifier: HostnameVerifier = HttpsURLConnection.getDefaultHostnameVerifier(),
        val nowMs: () -> Long = { System.nanoTime() / 1_000_000L },
    )

    private const val MAX_FETCH_RAW_BYTES = 512 * 1024
    private const val MAX_GREP_FILE_BYTES = 512 * 1024
    private const val MAX_REDIRECTS = 3
    private const val CANCELLED_ERROR = "Request cancelled."
    private val DEFAULT_HTTP_CONFIG = HttpRequestConfig()
    private val IPV4_LITERAL_RE = Regex("^\\d+(?:\\.\\d+){3}$")
    private val BINARY_EXTS = setOf("png", "jpg", "jpeg", "webp", "gif", "zip", "gz", "tar", "apk", "so", "bin", "wasm", "pdf", "mp3", "mp4", "db", "sqlite")
    private val SCRIPT_STYLE_RE = Regex("<(?:script|style|noscript)[^>]*>[\\s\\S]*?</(?:script|style|noscript)>", RegexOption.IGNORE_CASE)
    private val TAG_RE = Regex("<[^>]+>")
    private val WS_RE = Regex("\\s+")
    private val DDG_LINK_RE = Regex("""<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>""", RegexOption.IGNORE_CASE)
    private val DDG_SNIPPET_RE = Regex("""<(?:a|div|span)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)</(?:a|div|span)>""", RegexOption.IGNORE_CASE)

    internal fun isPrivateOrBlockedAddress(addr: InetAddress): Boolean {
        if (addr.isAnyLocalAddress || addr.isLoopbackAddress || addr.isLinkLocalAddress || addr.isSiteLocalAddress || addr.isMulticastAddress) {
            return true
        }
        if (addr is Inet4Address) {
            val b = addr.address
            val a = b[0].toInt() and 0xff
            val c = b[1].toInt() and 0xff
            if (a == 0 || a == 10 || a == 127) return true
            if (a == 100 && c in 64..127) return true // CGNAT / Tailnet
            if (a == 169 && c == 254) return true
            if (a == 172 && c in 16..31) return true
            if (a == 192 && c == 168) return true
            if (a == 198 && (c == 18 || c == 19)) return true // Clash fake-ip / benchmark
            if (a >= 224) return true
            return false
        }
        if (addr is Inet6Address) {
            val b = addr.address
            val b0 = b[0].toInt() and 0xff
            val b1 = b[1].toInt() and 0xff
            if ((b0 and 0xfe) == 0xfc) return true // ULA fc00::/7
            if (b0 == 0xfe && (b1 and 0xc0) == 0x80) return true // fe80::/10
            if (b0 == 0x20 && b1 == 0x02) return true // 6to4
            if (b0 == 0x20 && b1 == 0x01 && (b[2].toInt() and 0xff) == 0 && (b[3].toInt() and 0xff) == 0) return true // Teredo
            // IPv4-mapped ::ffff:0:0/96
            val isMapped = (0..9).all { b[it].toInt() == 0 } && (b[10].toInt() and 0xff) == 0xff && (b[11].toInt() and 0xff) == 0xff
            if (isMapped) {
                val v4 = runCatching { InetAddress.getByAddress(b.copyOfRange(12, 16)) }.getOrNull()
                if (v4 != null && isPrivateOrBlockedAddress(v4)) return true
            }
        }
        return false
    }

    internal fun validateSafePublicUrl(
        rawUrl: String,
        resolveHost: (String) -> Array<InetAddress> = DEFAULT_HTTP_CONFIG.resolveHost,
    ): Pair<ValidatedPublicUrl?, String?> {
        val clean = rawUrl.trim()
        val uri = runCatching { URI(clean) }.getOrNull() ?: return null to "Invalid URL format."
        val scheme = uri.scheme?.lowercase(Locale.US).orEmpty()
        if (scheme != "http" && scheme != "https") return null to "Only http/https URLs are allowed."
        if (!uri.userInfo.isNullOrBlank()) return null to "Embedded URL credentials are forbidden."
        val host = uri.host?.trim()?.removePrefix("[")?.removeSuffix("]")?.lowercase(Locale.US)?.trimEnd('.').orEmpty()
        if (host.isEmpty()) return null to "Missing URL hostname."
        if (host == "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
            return null to "Local/internal hostname is blocked by SSRF guard."
        }
        val resolved = runCatching { resolveHost(host) }.getOrNull()
            ?: return null to "DNS resolution failed for $host."
        if (resolved.isEmpty() || resolved.any(::isPrivateOrBlockedAddress)) {
            return null to "Target host resolves to a private, loopback, or reserved IP address."
        }
        return ValidatedPublicUrl(uri = uri, host = host, addresses = resolved.toList()) to null
    }

    internal fun buildPinnedUrl(uri: URI, address: InetAddress): URL {
        val scheme = uri.scheme.lowercase(Locale.US)
        val rawIp = address.hostAddress?.substringBefore('%').orEmpty()
        val hostPart = if (address is Inet6Address || rawIp.contains(':')) "[$rawIp]" else rawIp
        val portPart = if (uri.port != -1) ":${uri.port}" else ""
        val pathPart = uri.rawPath.orEmpty().ifEmpty { "/" }
        val queryPart = uri.rawQuery?.let { "?$it" }.orEmpty()
        return URL("$scheme://$hostPart$portPart$pathPart$queryPart")
    }

    internal fun formatHostHeader(uri: URI): String {
        val rawHost = uri.host?.trim().orEmpty()
        val scheme = uri.scheme?.lowercase(Locale.US).orEmpty()
        val port = uri.port
        val isDefaultPort = port == -1 || (scheme == "http" && port == 80) || (scheme == "https" && port == 443)
        return if (isDefaultPort) rawHost else "$rawHost:$port"
    }

    private fun isIpLiteral(host: String): Boolean =
        host.contains(':') || IPV4_LITERAL_RE.matches(host)

    internal fun createSniPinnedSslSocketFactory(
        sniHost: String,
        delegate: SSLSocketFactory = DEFAULT_HTTP_CONFIG.baseSslSocketFactory(),
    ): SSLSocketFactory {
        val sniServerName = if (sniHost.isNotEmpty() && !isIpLiteral(sniHost)) {
            runCatching { SNIHostName(sniHost) }.getOrNull()
        } else null
        fun configureSni(socket: Socket): Socket =
            if (socket is SSLSocket && sniServerName != null) {
                SniPinnedSslSocket(socket, sniServerName)
            } else {
                socket
            }
        return object : SSLSocketFactory() {
            override fun getDefaultCipherSuites(): Array<String> = delegate.defaultCipherSuites
            override fun getSupportedCipherSuites(): Array<String> = delegate.supportedCipherSuites
            override fun createSocket(): Socket = configureSni(delegate.createSocket())
            override fun createSocket(s: Socket, host: String, port: Int, autoClose: Boolean): Socket =
                configureSni(delegate.createSocket(s, sniHost.ifEmpty { host }, port, autoClose))
            override fun createSocket(host: String, port: Int): Socket =
                configureSni(delegate.createSocket(host, port))
            override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
                configureSni(delegate.createSocket(host, port, localHost, localPort))
            override fun createSocket(host: InetAddress, port: Int): Socket =
                configureSni(delegate.createSocket(host, port))
            override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket =
                configureSni(delegate.createSocket(address, port, localAddress, localPort))
        }
    }

    internal fun stripHtmlToText(raw: String): String {
        val noScript = SCRIPT_STYLE_RE.replace(raw, " ")
        val noTags = TAG_RE.replace(noScript, " ")
        return WS_RE.replace(
            noTags
                .replace("&amp;", "&")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&#39;", "'")
                .replace("&#x27;", "'")
                .replace("&nbsp;", " "),
            " ",
        ).trim()
    }

    internal fun verifyPinnedHostname(
        expectedHost: String,
        session: SSLSession,
        baseVerifier: HostnameVerifier = DEFAULT_HTTP_CONFIG.baseHostnameVerifier,
    ): Boolean {
        if (baseVerifier.verify(expectedHost, session)) return true
        // OpenJDK's default HostnameVerifier is a no-op stub returning false; verify the leaf X.509 cert directly.
        if (baseVerifier.javaClass.name != "javax.net.ssl.HttpsURLConnection\$DefaultHostnameVerifier") return false
        val leaf = runCatching { session.peerCertificates.firstOrNull() as? X509Certificate }.getOrNull() ?: return false
        return verifyX509CertificateHostname(expectedHost, leaf)
    }

    private fun verifyX509CertificateHostname(expectedHost: String, cert: X509Certificate): Boolean {
        val normalized = expectedHost.trim().removePrefix("[").removeSuffix("]").lowercase(Locale.US).trimEnd('.')
        if (normalized.isEmpty()) return false
        val sans = runCatching { cert.subjectAlternativeNames }.getOrNull().orEmpty()
        if (isIpLiteral(normalized)) {
            val expectedIp = runCatching { InetAddress.getByName(normalized) }.getOrNull() ?: return false
            return sans.any { entry ->
                entry.size >= 2 && (entry[0] as? Int) == 7 &&
                    runCatching { InetAddress.getByName(entry[1].toString()) == expectedIp }.getOrDefault(false)
            }
        }
        val dnsNames = sans.mapNotNull { entry ->
            if (entry.size >= 2 && (entry[0] as? Int) == 2) entry[1]?.toString()?.lowercase(Locale.US)?.trimEnd('.') else null
        }
        return dnsNames.any { matchesDnsPattern(normalized, it) }
    }

    internal fun matchesDnsPattern(host: String, pattern: String): Boolean {
        if (host == pattern) return true
        if (!pattern.startsWith("*.")) return false
        val suffix = pattern.substring(1) // ".example.com"
        if (suffix.indexOf('.', 1) < 0 || suffix.contains("..")) return false
        if (!host.endsWith(suffix)) return false
        val prefix = host.removeSuffix(suffix)
        return prefix.isNotEmpty() && !prefix.contains('.')
    }

    internal fun readBoundedHttp(
        rawUrl: String,
        timeoutMs: Int = 12_000,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
        config: HttpRequestConfig = DEFAULT_HTTP_CONFIG,
    ): Triple<Int, String, String> {
        val deadlineMs = config.nowMs() + timeoutMs.coerceAtLeast(1).toLong()
        var current = rawUrl
        for (hop in 0..MAX_REDIRECTS) {
            if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled)) {
                return Triple(-1, "", CANCELLED_ERROR)
            }
            val (validated, err) = validateSafePublicUrl(current, config.resolveHost)
            if (validated == null) return Triple(-1, "", err ?: "SSRF blocked.")
            if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled)) {
                return Triple(-1, "", CANCELLED_ERROR)
            }
            val candidates = validated.addresses.distinct()
            var nextRedirectUrl: String? = null
            var lastConnectError: IOException? = null
            for ((index, address) in candidates.withIndex()) {
                if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled)) {
                    return Triple(-1, "", CANCELLED_ERROR)
                }
                val remainingMs = deadlineMs - config.nowMs()
                if (remainingMs <= 0L) {
                    throw if (lastConnectError is SocketTimeoutException) {
                        lastConnectError
                    } else {
                        SocketTimeoutException("Timed out connecting to ${validated.host}.").apply {
                            if (lastConnectError != null) initCause(lastConnectError)
                        }
                    }
                }
                val remainingAttempts = candidates.size - index
                val attemptConnectTimeoutMs = (remainingMs / remainingAttempts)
                    .coerceIn(1L, Int.MAX_VALUE.toLong())
                    .toInt()
                val attemptReadTimeoutMs = remainingMs
                    .coerceIn(1L, Int.MAX_VALUE.toLong())
                    .toInt()
                val pinnedUrl = buildPinnedUrl(validated.uri, address)
                val abortedByHook = AtomicBoolean(false)
                var conn: HttpURLConnection? = null
                var abortHookRegistered = false
                var responseReceived = false
                var hostnameVerificationFailed = false
                try {
                    conn = config.openConnection(pinnedUrl, Proxy.NO_PROXY).apply {
                        requestMethod = "GET"
                        instanceFollowRedirects = false
                        connectTimeout = attemptConnectTimeoutMs
                        readTimeout = attemptReadTimeoutMs
                        setRequestProperty("Host", formatHostHeader(validated.uri))
                        setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android) Osmat/${LoopbackControlServer.SERVER_VERSION}")
                        setRequestProperty("Accept", "text/html,application/json,text/plain;q=0.9,*/*;q=0.8")
                        if (this is HttpsURLConnection) {
                            sslSocketFactory = createSniPinnedSslSocketFactory(validated.host, config.baseSslSocketFactory())
                            hostnameVerifier = HostnameVerifier { _, session ->
                                verifyPinnedHostname(validated.host, session, config.baseHostnameVerifier).also { verified ->
                                    if (!verified) hostnameVerificationFailed = true
                                }
                            }
                        }
                    }
                    abortHookRegistered = true
                    if (!AgentHubHttpCancelSupport.registerAbortableConnection(conn, isCancelled, onAbortableConnection, abortedByHook) ||
                        AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)
                    ) {
                        return Triple(-1, "", CANCELLED_ERROR)
                    }
                    val code = conn.responseCode
                    responseReceived = true
                    if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) {
                        return Triple(-1, "", CANCELLED_ERROR)
                    }
                    if (code in 300..399) {
                        val loc = conn.getHeaderField("Location")?.trim().orEmpty()
                        if (loc.isEmpty() || hop >= MAX_REDIRECTS) {
                            return Triple(code, "", "Redirect limit exceeded or missing Location header.")
                        }
                        nextRedirectUrl = validated.uri.resolve(loc).toString()
                        break
                    }
                    val contentType = conn.contentType.orEmpty()
                    val stream = if (code in 200..299) conn.inputStream else (conn.errorStream ?: conn.inputStream)
                    val baos = ByteArrayOutputStream(8192)
                    if (stream != null) {
                        val buf = ByteArray(8192)
                        var total = 0
                        stream.use { ins ->
                            while (total < MAX_FETCH_RAW_BYTES) {
                                if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) {
                                    return Triple(-1, "", CANCELLED_ERROR)
                                }
                                val n = ins.read(buf, 0, minOf(buf.size, MAX_FETCH_RAW_BYTES - total))
                                if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) {
                                    return Triple(-1, "", CANCELLED_ERROR)
                                }
                                if (n <= 0) break
                                if (config.nowMs() >= deadlineMs) {
                                    throw SocketTimeoutException("Timed out reading from ${validated.host}.")
                                }
                                baos.write(buf, 0, n)
                                total += n
                            }
                        }
                    }
                    return Triple(code, contentType, baos.toString(StandardCharsets.UTF_8.name()))
                } catch (ex: IOException) {
                    if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) {
                        return Triple(-1, "", CANCELLED_ERROR)
                    }
                    if (ex is SSLException || hostnameVerificationFailed || responseReceived || index >= candidates.lastIndex) {
                        throw if (hostnameVerificationFailed && ex !is SSLException) {
                            SSLPeerUnverifiedException("Hostname ${validated.host} not verified.").apply { initCause(ex) }
                        } else {
                            ex
                        }
                    }
                    lastConnectError = ex
                } catch (ex: RuntimeException) {
                    // A concurrent disconnect() can surface as an NPE inside HttpURLConnection.
                    if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) {
                        return Triple(-1, "", CANCELLED_ERROR)
                    }
                    throw ex
                } finally {
                    if (abortHookRegistered) {
                        AgentHubHttpCancelSupport.clearAbortableConnection(onAbortableConnection)
                    }
                    runCatching { conn?.disconnect() }
                }
            }
            if (nextRedirectUrl != null) {
                current = nextRedirectUrl
                continue
            }
            throw lastConnectError ?: IOException("Failed to connect to ${validated.host}.")
        }
        return Triple(-1, "", "Too many redirects.")
    }

    fun executeWebFetch(
        args: JsonObject,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): Pair<Boolean, String> = executeWebFetchInternal(args, isCancelled, onAbortableConnection, DEFAULT_HTTP_CONFIG)

    internal fun executeWebFetchInternal(
        args: JsonObject,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
        config: HttpRequestConfig = DEFAULT_HTTP_CONFIG,
    ): Pair<Boolean, String> {
        val url = args["url"].strOrNull().orEmpty().trim()
        val maxChars = (args["maxChars"].intOrNull() ?: 12_000).coerceIn(500, 32_000)
        if (url.isEmpty()) return false to """{"ok":false,"error":"url is required."}"""
        val (status, contentType, body) = runCatching {
            readBoundedHttp(url, isCancelled = isCancelled, onAbortableConnection = onAbortableConnection, config = config)
        }.getOrElse {
            return false to buildJsonObject { put("ok", false); put("url", url); put("error", it.message ?: "Network error") }.toString()
        }
        if (status < 0) {
            return false to buildJsonObject { put("ok", false); put("url", url); put("error", body) }.toString()
        }
        val isHtml = contentType.lowercase(Locale.US).contains("text/html") || body.trimStart().startsWith("<")
        val cleaned = if (isHtml) stripHtmlToText(body) else body.replace("\r\n", "\n").trim()
        val truncated = cleaned.length > maxChars
        val ok = status in 200..299
        return ok to buildJsonObject {
            put("ok", ok)
            put("url", url)
            put("status", status)
            put("contentType", contentType)
            put("truncated", truncated)
            put("content", cleaned.take(maxChars))
            if (!ok) put("error", "HTTP $status")
        }.toString()
    }

    internal fun parseDuckDuckGoHtml(html: String, maxResults: Int): List<Triple<String, String, String>> {
        val links = DDG_LINK_RE.findAll(html).toList()
        val snips = DDG_SNIPPET_RE.findAll(html).toList()
        val out = ArrayList<Triple<String, String, String>>(maxResults)
        val seen = HashSet<String>()
        for (i in links.indices) {
            if (out.size >= maxResults) break
            val m = links[i]
            val rawHref = m.groupValues[1].replace("&amp;", "&").trim()
            val title = stripHtmlToText(m.groupValues[2]).take(180)
            val resolvedUrl = runCatching {
                val normalized = if (rawHref.startsWith("//")) "https:$rawHref" else rawHref
                val uri = URI("https://html.duckduckgo.com").resolve(normalized)
                val uddg = uri.rawQuery?.split('&')?.firstOrNull { it.startsWith("uddg=") }?.substringAfter("uddg=")
                if (!uddg.isNullOrBlank()) URLDecoder.decode(uddg, "UTF-8") else uri.toString()
            }.getOrDefault("")
            if (!resolvedUrl.startsWith("http://", true) && !resolvedUrl.startsWith("https://", true)) continue
            if (title.isEmpty() || !seen.add(resolvedUrl)) continue
            val nextStart = links.getOrNull(i + 1)?.range?.first ?: html.length
            val snippet = snips.firstOrNull { it.range.first > m.range.first && it.range.first < nextStart }
                ?.let { stripHtmlToText(it.groupValues[1]).take(320) }
                .orEmpty()
            out.add(Triple(title, resolvedUrl, snippet))
        }
        return out
    }

    fun executeWebSearch(
        args: JsonObject,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): Pair<Boolean, String> = executeWebSearchInternal(args, isCancelled, onAbortableConnection, DEFAULT_HTTP_CONFIG)

    internal fun executeWebSearchInternal(
        args: JsonObject,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
        config: HttpRequestConfig = DEFAULT_HTTP_CONFIG,
    ): Pair<Boolean, String> {
        val query = args["query"].strOrNull().orEmpty().trim()
        val maxResults = (args["maxResults"].intOrNull() ?: 6).coerceIn(1, 10)
        if (query.isEmpty()) return false to """{"ok":false,"error":"Non-empty query is required."}"""
        val url = "https://html.duckduckgo.com/html/?q=${URLEncoder.encode(query, "UTF-8")}"
        val (status, _, html) = runCatching {
            readBoundedHttp(url, timeoutMs = 12_000, isCancelled = isCancelled, onAbortableConnection = onAbortableConnection, config = config)
        }.getOrElse {
            return false to buildJsonObject { put("ok", false); put("query", query); put("error", it.message ?: "Search network error") }.toString()
        }
        if (status < 0) {
            return false to buildJsonObject { put("ok", false); put("query", query); put("error", html.ifBlank { "Search request failed." }) }.toString()
        }
        if (status !in 200..299) {
            return false to buildJsonObject { put("ok", false); put("query", query); put("error", "Search upstream returned HTTP $status") }.toString()
        }
        val hits = parseDuckDuckGoHtml(html, maxResults)
        return true to buildJsonObject {
            put("ok", true)
            put("query", query)
            put("results", buildJsonArray {
                for ((title, href, snippet) in hits) {
                    add(buildJsonObject { put("title", title); put("url", href); put("snippet", snippet) })
                }
            })
        }.toString()
    }

    fun executeGrepSearch(workspaceRoot: File, args: JsonObject): Pair<Boolean, String> {
        val pattern = args["pattern"].strOrNull().orEmpty()
        if (pattern.isEmpty()) return false to """{"ok":false,"error":"Non-empty pattern is required."}"""
        val subPath = args["path"].strOrNull() ?: args["subPath"].strOrNull().orEmpty()
        val caseSensitive = args["caseSensitive"].boolOrNull() == true
        val maxResults = (args["maxResults"].intOrNull() ?: 40).coerceIn(1, 80)
        val (dir, err) = WorkspacePathGuard.resolveWorkspacePath(workspaceRoot, subPath, allowRoot = true)
        if (dir == null || !dir.exists()) {
            return false to buildJsonObject { put("ok", false); put("error", err ?: "Target path not found.") }.toString()
        }
        val regex = runCatching {
            if (caseSensitive) Regex(pattern) else Regex(pattern, RegexOption.IGNORE_CASE)
        }.getOrElse {
            Regex(Regex.escape(pattern), if (caseSensitive) emptySet() else setOf(RegexOption.IGNORE_CASE))
        }
        val rootCanon = WorkspacePathGuard.canonicalizeRoot(workspaceRoot)
            ?: return false to buildJsonObject { put("ok", false); put("error", "Failed to resolve workspace root.") }.toString()
        val rootPrefix = WorkspacePathGuard.rootPrefix(rootCanon)
        val visitedDirs = HashSet<String>()
        val hits = ArrayList<JsonObject>(minOf(maxResults, 32))
        var scannedFiles = 0
        fun scanFile(file: File, rel: String) {
            if (hits.size >= maxResults || scannedFiles >= 400) return
            if (!file.isFile || file.length() > MAX_GREP_FILE_BYTES || file.extension.lowercase(Locale.US) in BINARY_EXTS) return
            scannedFiles += 1
            runCatching {
                file.bufferedReader(StandardCharsets.UTF_8).useLines { lines ->
                    var lineNo = 0
                    for (line in lines) {
                        lineNo += 1
                        if (regex.containsMatchIn(line)) {
                            hits.add(buildJsonObject {
                                put("path", rel)
                                put("line", lineNo)
                                put("text", line.trim().take(240))
                            })
                            if (hits.size >= maxResults) break
                        }
                    }
                }
            }
        }
        fun walkDir(current: File, depth: Int) {
            if (hits.size >= maxResults || scannedFiles >= 400 || depth > 8) return
            for (child in current.listFiles().orEmpty().sortedBy { it.name }) {
                if (hits.size >= maxResults || scannedFiles >= 400) break
                val confined = WorkspacePathGuard.resolveConfinedChild(rootCanon, child) ?: continue
                val canon = confined.canonicalFile
                if (canon.isDirectory) {
                    if (visitedDirs.add(canon.path)) walkDir(canon, depth + 1)
                } else {
                    scanFile(canon, confined.relativePath)
                }
            }
        }
        if (dir.isDirectory) {
            visitedDirs.add(dir.path)
            walkDir(dir, 0)
        } else {
            scanFile(dir, dir.path.removePrefix(rootPrefix).replace('\\', '/'))
        }
        return true to buildJsonObject {
            put("ok", true)
            put("pattern", pattern)
            put("count", hits.size)
            put("matches", buildJsonArray { hits.forEach { add(it) } })
        }.toString()
    }

    fun executeDeleteFile(workspaceRoot: File, args: JsonObject): Pair<Boolean, String> {
        val relPath = args["path"].strOrNull().orEmpty()
        val (file, err) = WorkspacePathGuard.resolveWorkspacePath(workspaceRoot, relPath, allowRoot = false)
        if (file == null || !file.exists()) {
            return false to buildJsonObject { put("ok", false); put("error", err ?: "File not found: $relPath") }.toString()
        }
        if (file.isDirectory) {
            return false to buildJsonObject { put("ok", false); put("error", "Refused to delete directory with delete_file: $relPath") }.toString()
        }
        val deleted = file.delete()
        return deleted to buildJsonObject {
            put("ok", deleted)
            put("path", relPath.trim())
            if (!deleted) put("error", "Failed to delete file.")
        }.toString()
    }
}
