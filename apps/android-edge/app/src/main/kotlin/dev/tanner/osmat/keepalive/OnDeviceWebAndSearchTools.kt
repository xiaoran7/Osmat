package dev.tanner.osmat.keepalive

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.URI
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.Locale

/**
 * Isolated on-device Android web & code-search tools (`OnDeviceWebAndSearchTools.kt`):
 * - SSRF-guarded `web_fetch` (DNS private/CGNAT/fake-ip/ULA checks + manual redirect validation + 512 KiB cap)
 * - Zero-config `web_search` via DuckDuckGo HTML extraction
 * - Confined workspace `grep_search` & `delete_file`
 *
 * Author: Tanner
 */
internal object OnDeviceWebAndSearchTools {

    private const val MAX_FETCH_RAW_BYTES = 512 * 1024
    private const val MAX_GREP_FILE_BYTES = 512 * 1024
    private const val MAX_REDIRECTS = 3
    private val FORBIDDEN_SEGMENTS = setOf(".git", ".ssh", ".osmat-data")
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

    internal fun validateSafePublicUrl(rawUrl: String): Pair<URI?, String?> {
        val clean = rawUrl.trim()
        val uri = runCatching { URI(clean) }.getOrNull() ?: return null to "Invalid URL format."
        val scheme = uri.scheme?.lowercase(Locale.US).orEmpty()
        if (scheme != "http" && scheme != "https") return null to "Only http/https URLs are allowed."
        if (!uri.userInfo.isNullOrBlank()) return null to "Embedded URL credentials are forbidden."
        val host = uri.host?.trim()?.lowercase(Locale.US)?.trimEnd('.').orEmpty()
        if (host.isEmpty()) return null to "Missing URL hostname."
        if (host == "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
            return null to "Local/internal hostname is blocked by SSRF guard."
        }
        val resolved = runCatching { InetAddress.getAllByName(host) }.getOrNull()
            ?: return null to "DNS resolution failed for $host."
        if (resolved.isEmpty() || resolved.any(::isPrivateOrBlockedAddress)) {
            return null to "Target host resolves to a private, loopback, or reserved IP address."
        }
        return uri to null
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

    private fun readBoundedHttp(rawUrl: String, timeoutMs: Int = 12_000): Triple<Int, String, String> {
        var current = rawUrl
        for (hop in 0..MAX_REDIRECTS) {
            val (uri, err) = validateSafePublicUrl(current)
            if (uri == null) return Triple(-1, "", err ?: "SSRF blocked.")
            val conn = (URL(uri.toString()).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                instanceFollowRedirects = false
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android) Osmat/${LoopbackControlServer.SERVER_VERSION}")
                setRequestProperty("Accept", "text/html,application/json,text/plain;q=0.9,*/*;q=0.8")
            }
            try {
                val code = conn.responseCode
                if (code in 300..399) {
                    val loc = conn.getHeaderField("Location")?.trim().orEmpty()
                    if (loc.isEmpty() || hop >= MAX_REDIRECTS) {
                        return Triple(code, "", "Redirect limit exceeded or missing Location header.")
                    }
                    current = uri.resolve(loc).toString()
                    continue
                }
                val contentType = conn.contentType.orEmpty()
                val stream = if (code in 200..299) conn.inputStream else (conn.errorStream ?: conn.inputStream)
                val baos = ByteArrayOutputStream(8192)
                if (stream != null) {
                    val buf = ByteArray(8192)
                    var total = 0
                    stream.use { ins ->
                        while (total < MAX_FETCH_RAW_BYTES) {
                            val n = ins.read(buf, 0, minOf(buf.size, MAX_FETCH_RAW_BYTES - total))
                            if (n <= 0) break
                            baos.write(buf, 0, n)
                            total += n
                        }
                    }
                }
                return Triple(code, contentType, baos.toString(StandardCharsets.UTF_8.name()))
            } finally {
                conn.disconnect()
            }
        }
        return Triple(-1, "", "Too many redirects.")
    }

    fun executeWebFetch(args: JsonObject): Pair<Boolean, String> {
        val url = args["url"].strOrNull().orEmpty().trim()
        val maxChars = (args["maxChars"].intOrNull() ?: 12_000).coerceIn(500, 32_000)
        if (url.isEmpty()) return false to """{"ok":false,"error":"url is required."}"""
        val (status, contentType, body) = runCatching { readBoundedHttp(url) }
            .getOrElse { return false to buildJsonObject { put("ok", false); put("url", url); put("error", it.message ?: "Network error") }.toString() }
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

    fun executeWebSearch(args: JsonObject): Pair<Boolean, String> {
        val query = args["query"].strOrNull().orEmpty().trim()
        val maxResults = (args["maxResults"].intOrNull() ?: 6).coerceIn(1, 10)
        if (query.isEmpty()) return false to """{"ok":false,"error":"Non-empty query is required."}"""
        val url = "https://html.duckduckgo.com/html/?q=${URLEncoder.encode(query, "UTF-8")}"
        val (status, _, html) = runCatching { readBoundedHttp(url, timeoutMs = 12_000) }
            .getOrElse { return false to buildJsonObject { put("ok", false); put("query", query); put("error", it.message ?: "Search network error") }.toString() }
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

    private fun resolveWorkspaceTarget(workspaceRoot: File, relPath: String, allowRoot: Boolean = false): Pair<File?, String?> {
        val root = workspaceRoot.apply { mkdirs() }.canonicalFile
        val rootPrefix = root.path + File.separator
        val clean = relPath.trim().replace('\\', '/').trimStart('/')
        if (!allowRoot && clean.isEmpty()) return null to "Path is required."
        if (clean.split('/').any { it == ".." || it.lowercase(Locale.US) in FORBIDDEN_SEGMENTS }) {
            return null to "Path escapes workspace or targets a protected directory."
        }
        val target = if (clean.isEmpty()) root else File(root, clean)
        val canon = runCatching { target.canonicalFile }.getOrNull() ?: return null to "Failed to resolve canonical path."
        if (canon.path != root.path && !canon.path.startsWith(rootPrefix)) return null to "Path escapes workspace root."
        return canon to null
    }

    fun executeGrepSearch(workspaceRoot: File, args: JsonObject): Pair<Boolean, String> {
        val pattern = args["pattern"].strOrNull().orEmpty()
        if (pattern.isEmpty()) return false to """{"ok":false,"error":"Non-empty pattern is required."}"""
        val subPath = args["path"].strOrNull() ?: args["subPath"].strOrNull().orEmpty()
        val caseSensitive = args["caseSensitive"].boolOrNull() == true
        val maxResults = (args["maxResults"].intOrNull() ?: 40).coerceIn(1, 80)
        val (dir, err) = resolveWorkspaceTarget(workspaceRoot, subPath, allowRoot = true)
        if (dir == null || !dir.exists()) {
            return false to buildJsonObject { put("ok", false); put("error", err ?: "Target path not found.") }.toString()
        }
        val regex = runCatching {
            if (caseSensitive) Regex(pattern) else Regex(pattern, RegexOption.IGNORE_CASE)
        }.getOrElse {
            Regex(Regex.escape(pattern), if (caseSensitive) emptySet() else setOf(RegexOption.IGNORE_CASE))
        }
        val rootPrefix = workspaceRoot.canonicalFile.path + File.separator
        val hits = ArrayList<JsonObject>(minOf(maxResults, 32))
        var scannedFiles = 0
        fun walk(file: File, depth: Int) {
            if (hits.size >= maxResults || scannedFiles >= 400 || depth > 8) return
            if (file.isDirectory) {
                if (file.name.lowercase(Locale.US) in FORBIDDEN_SEGMENTS || file.name.startsWith(".osmat-tmp")) return
                file.listFiles().orEmpty().sortedBy { it.name }.forEach { walk(it, depth + 1) }
                return
            }
            if (!file.isFile || file.length() > MAX_GREP_FILE_BYTES || file.extension.lowercase(Locale.US) in BINARY_EXTS) return
            scannedFiles += 1
            val rel = file.canonicalFile.path.removePrefix(rootPrefix).replace('\\', '/')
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
        walk(dir, 0)
        return true to buildJsonObject {
            put("ok", true)
            put("pattern", pattern)
            put("count", hits.size)
            put("matches", buildJsonArray { hits.forEach { add(it) } })
        }.toString()
    }

    fun executeDeleteFile(workspaceRoot: File, args: JsonObject): Pair<Boolean, String> {
        val relPath = args["path"].strOrNull().orEmpty()
        val (file, err) = resolveWorkspaceTarget(workspaceRoot, relPath, allowRoot = false)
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
