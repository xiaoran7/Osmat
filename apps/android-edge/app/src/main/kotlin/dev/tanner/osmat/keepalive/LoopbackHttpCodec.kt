package dev.tanner.osmat.keepalive

import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.Locale

/**
 * Lightweight HTTP/1.1 request parser, static asset MIME resolver, SSE stream writer,
 * and cookie-free response serializer for [LoopbackControlServer].
 *
 * Author: Tanner
 */
internal object LoopbackHttpCodec {

    const val MAX_BODY_BYTES = 1_048_576
    const val MAX_RUN_STREAM_BODY_BYTES = 28 * 1024 * 1024
    const val MAX_UPLOAD_BODY_BYTES = 32 * 1024 * 1024
    private const val MAX_REMOTE_COMMAND_BODY_BYTES = 10 * 1024 * 1024
    private val remoteCommandPath = Regex("/v3/remote/(?:runners/[^/]+/commands|sessions/[^/]+/[^/]+/queue)")
    private val runPromptPath = Regex("/v1/runs/(?:stream|[^/]+/steer)")
    private const val MAX_HEADER_COUNT = 128
    private val SSE_LINE_SPLIT_REGEX = Regex("\\r\\n|\\r|\\n")

    class HttpProtocolException(
        val status: Int,
        val errorCode: String,
        message: String = errorCode,
    ) : Exception(message)

    data class ParsedHttpRequest(
        val method: String,
        val path: String,
        val query: Map<String, String>,
        val rawHeaders: Map<String, String>,
        val body: String,
        val rawQuery: String = "",
        val bodyBytes: ByteArray = ByteArray(0),
        val httpVersion: String = "HTTP/1.1",
    )

    fun readRequest(input: InputStream): ParsedHttpRequest? {
        val lineBuf = ByteArray(4096)
        val requestLine = readAsciiLine(input, lineBuf) ?: return null
        val parts = requestLine.split(' ')
        if (parts.size < 2 || parts[0].isBlank() || !parts[1].startsWith('/')) {
            throw HttpProtocolException(400, "bad_request")
        }
        val method = parts[0].uppercase(Locale.US)
        val rawTarget = parts[1]
        val httpVersion = parts.getOrNull(2)?.uppercase(Locale.US) ?: "HTTP/1.0"
        val qIndex = rawTarget.indexOf('?')
        val path = if (qIndex >= 0) rawTarget.substring(0, qIndex) else rawTarget
        val rawQuery = if (qIndex >= 0) rawTarget.substring(qIndex + 1) else ""
        validateRawPercentSequences(path)

        val headers = LinkedHashMap<String, String>(12)
        var rawContentLength: String? = null
        var hasTransferEncoding = false
        var headerCount = 0
        while (true) {
            val line = readAsciiLine(input, lineBuf) ?: break
            if (line.isEmpty()) break
            headerCount += 1
            if (headerCount > MAX_HEADER_COUNT) {
                throw HttpProtocolException(400, "too_many_headers")
            }
            val colon = line.indexOf(':')
            if (colon > 0) {
                val name = line.substring(0, colon).trim()
                val value = line.substring(colon + 1).trim()
                if (name.equals("connection", ignoreCase = true)) {
                    val existingKey = headers.keys.firstOrNull { it.equals("connection", ignoreCase = true) } ?: name
                    val prev = headers[existingKey]
                    headers[existingKey] = if (prev.isNullOrEmpty()) value else "$prev, $value"
                } else {
                    headers[name] = value
                }
                if (name.equals("transfer-encoding", ignoreCase = true)) {
                    hasTransferEncoding = true
                } else if (name.equals("content-length", ignoreCase = true)) {
                    if (rawContentLength != null && rawContentLength != value) {
                        throw HttpProtocolException(400, "conflicting_content_length")
                    }
                    rawContentLength = value
                }
            }
        }

        val query = if (rawQuery.isNotEmpty()) parseQuery(rawQuery) else emptyMap()
        if (hasTransferEncoding) {
            throw HttpProtocolException(411, "transfer_encoding_not_supported")
        }

        val isBinaryUpload = method == "POST" && path == "/v1/plugins/dovet/upload"
        val maxLen = when {
            isBinaryUpload -> MAX_UPLOAD_BODY_BYTES
            method == "POST" && runPromptPath.matches(path) -> MAX_RUN_STREAM_BODY_BYTES
            method == "POST" && remoteCommandPath.matches(path) -> MAX_REMOTE_COMMAND_BODY_BYTES
            else -> MAX_BODY_BYTES
        }
        val contentLength = if (rawContentLength != null) {
            val parsedLen = rawContentLength.toLongOrNull()
                ?: throw HttpProtocolException(400, "invalid_content_length")
            if (parsedLen < 0L) {
                throw HttpProtocolException(400, "invalid_content_length")
            }
            if (parsedLen > maxLen.toLong()) {
                throw HttpProtocolException(413, "payload_too_large")
            }
            parsedLen.toInt()
        } else {
            0
        }

        val rawBytes = if (contentLength > 0) {
            val buf = ByteArray(contentLength)
            var offset = 0
            while (offset < contentLength) {
                val read = input.read(buf, offset, contentLength - offset)
                if (read <= 0) break
                offset += read
            }
            if (offset != contentLength) {
                throw HttpProtocolException(400, "incomplete_body")
            }
            buf
        } else {
            ByteArray(0)
        }
        val body = if (!isBinaryUpload && rawBytes.isNotEmpty()) {
            String(rawBytes, StandardCharsets.UTF_8)
        } else {
            ""
        }
        return ParsedHttpRequest(method, path, query, headers, body, rawQuery, rawBytes, httpVersion)
    }

    fun reasonPhrase(status: Int): String = when (status) {
        200 -> "OK"
        201 -> "Created"
        202 -> "Accepted"
        204 -> "No Content"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        403 -> "Forbidden"
        404 -> "Not Found"
        405 -> "Method Not Allowed"
        409 -> "Conflict"
        410 -> "Gone"
        411 -> "Length Required"
        413 -> "Payload Too Large"
        414 -> "URI Too Long"
        429 -> "Too Many Requests"
        500 -> "Internal Server Error"
        501 -> "Not Implemented"
        502 -> "Bad Gateway"
        503 -> "Service Unavailable"
        504 -> "Gateway Timeout"
        else -> "Error"
    }

    fun writeJsonResponse(
        output: OutputStream,
        status: Int,
        body: String,
        loopbackHost: String,
        boundPort: Int,
        keepAlive: Boolean = false,
        omitBody: Boolean = false,
        retryAfter: String? = null,
    ) {
        val reason = reasonPhrase(status)
        val payload = if (status == 204) ByteArray(0) else body.toByteArray(StandardCharsets.UTF_8)
        val safeRetryAfter = if (status == 200 || status == 429 || status == 503) {
            NativeAgentHubStreamPolicy.sanitizeRetryAfterHeader(retryAfter)
        } else {
            null
        }
        val header = buildString {
            append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
            if (status != 204) {
                append("Content-Type: application/json; charset=utf-8\r\n")
            }
            append("Content-Length: ").append(payload.size).append("\r\n")
            if (safeRetryAfter != null) {
                append("Retry-After: ").append(safeRetryAfter).append("\r\n")
            }
            append("X-Content-Type-Options: nosniff\r\n")
            append("X-Frame-Options: DENY\r\n")
            append("X-Osmat-Auth-Mode: cookie-free-bearer\r\n")
            append("Access-Control-Allow-Origin: http://$loopbackHost:$boundPort\r\n")
            append("Access-Control-Allow-Methods: GET, HEAD, POST, PATCH, PUT, DELETE, OPTIONS\r\n")
            append("Access-Control-Allow-Headers: Content-Type, Authorization, X-Osmat-Token, X-Magpie-Session, Last-Event-ID, If-None-Match, X-Dovet-Filename, X-Dovet-Room, X-Dovet-Summary, X-Dovet-Sender, X-Dovet-Sender-Name, X-Dovet-Allow-Sidecar, X-Dovet-Idempotency-Key\r\n")
            append(if (keepAlive) "Connection: keep-alive\r\nKeep-Alive: timeout=12, max=100\r\n\r\n" else "Connection: close\r\n\r\n")
        }.toByteArray(StandardCharsets.UTF_8)
        output.write(header)
        if (!omitBody && payload.isNotEmpty()) output.write(payload)
        output.flush()
    }

    fun writeBinaryStreamHeaders(
        output: OutputStream,
        status: Int,
        contentType: String,
        contentLength: Long,
        contentDisposition: String,
        loopbackHost: String,
        boundPort: Int,
    ) {
        val reason = reasonPhrase(status)
        val header = buildString {
            append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
            append("Content-Type: ").append(contentType).append("\r\n")
            if (contentLength >= 0L) {
                append("Content-Length: ").append(contentLength).append("\r\n")
            }
            append("Content-Disposition: ").append(contentDisposition).append("\r\n")
            append("X-Content-Type-Options: nosniff\r\n")
            append("Content-Security-Policy: default-src 'none'; sandbox\r\n")
            append("Cache-Control: private, max-age=300\r\n")
            append("X-Osmat-Auth-Mode: cookie-free-bearer\r\n")
            append("Access-Control-Allow-Origin: http://$loopbackHost:$boundPort\r\n")
            append("Connection: close\r\n\r\n")
        }.toByteArray(StandardCharsets.UTF_8)
        output.write(header)
    }

    fun writeBinaryResponse(
        output: OutputStream,
        status: Int,
        contentType: String,
        bytes: ByteArray,
        contentDisposition: String,
        loopbackHost: String,
        boundPort: Int,
        omitBody: Boolean = false,
    ) {
        writeBinaryStreamHeaders(output, status, contentType, bytes.size.toLong(), contentDisposition, loopbackHost, boundPort)
        if (!omitBody && bytes.isNotEmpty()) output.write(bytes)
        output.flush()
    }

    fun writeSseStreamHeaders(
        output: OutputStream,
        loopbackHost: String,
        boundPort: Int,
        extraHeaders: Map<String, String> = emptyMap(),
    ) {
        val headers = buildString {
            append("HTTP/1.1 200 OK\r\n")
            append("Content-Type: text/event-stream; charset=utf-8\r\n")
            append("Cache-Control: no-cache, no-transform\r\n")
            append("X-Accel-Buffering: no\r\n")
            append("X-Content-Type-Options: nosniff\r\n")
            append("X-Frame-Options: DENY\r\n")
            append("X-Osmat-Auth-Mode: cookie-free-bearer\r\n")
            append("Access-Control-Allow-Origin: http://$loopbackHost:$boundPort\r\n")
            append("Access-Control-Expose-Headers: X-Osmat-Run-Id, X-Osmat-Session-Id\r\n")
            for ((k, v) in extraHeaders) {
                val cleanK = k.replace("\r", "").replace("\n", "").trim()
                val cleanV = v.replace("\r", "").replace("\n", "").trim()
                if (cleanK.isNotEmpty() && cleanV.isNotEmpty()) {
                    append(cleanK).append(": ").append(cleanV).append("\r\n")
                }
            }
            append("Connection: close\r\n\r\n")
        }.toByteArray(StandardCharsets.UTF_8)
        output.write(headers)
        output.flush()
    }

    fun formatSseEvent(event: String, dataJson: String): String = buildString(dataJson.length + 32) {
        val cleanEvent = event.replace("\r", "").replace("\n", "")
        append("event: ").append(cleanEvent).append('\n')
        if ('\n' !in dataJson && '\r' !in dataJson) {
            append("data: ").append(dataJson).append("\n\n")
        } else {
            for (line in dataJson.split(SSE_LINE_SPLIT_REGEX)) {
                append("data: ").append(line).append('\n')
            }
            append('\n')
        }
    }

    fun formatSseEventWithId(seq: Long, event: String, dataJson: String): String = buildString(dataJson.length + 48) {
        append("id: ").append(seq).append('\n')
        append(formatSseEvent(event, dataJson))
    }

    fun writeSseEvent(output: OutputStream, event: String, dataJson: String) {
        val frame = formatSseEvent(event, dataJson).toByteArray(StandardCharsets.UTF_8)
        output.write(frame)
        output.flush()
    }

    fun writeSseEventWithId(output: OutputStream, seq: Long, event: String, dataJson: String, flush: Boolean = true) {
        val frame = formatSseEventWithId(seq, event, dataJson).toByteArray(StandardCharsets.UTF_8)
        output.write(frame)
        if (flush) output.flush()
    }

    fun writeStaticAsset(
        output: OutputStream,
        method: String,
        rawPath: String,
        assetLoader: ((String) -> ByteArray?)?,
        loopbackHost: String,
        boundPort: Int,
        keepAlive: Boolean = false,
    ) {
        val isHead = method.equals("HEAD", ignoreCase = true)
        val normalized = decodeUrlPath(rawPath)
            .trimStart('/')
            .ifEmpty { "index.html" }
        if (normalized.contains('\\') || normalized.split('/').any { it == ".." || it == "." }) {
            writeJsonResponse(output, 403, """{"ok":false,"error":"forbidden_path"}""", loopbackHost, boundPort, keepAlive, omitBody = isHead)
            return
        }
        val bytes = assetLoader?.invoke(normalized)
            ?: if (!normalized.contains('.')) assetLoader?.invoke("index.html") else null
        if (bytes == null) {
            writeJsonResponse(output, 404, """{"ok":false,"error":"asset_not_found"}""", loopbackHost, boundPort, keepAlive, omitBody = isHead)
            return
        }
        val isHashedAsset = normalized.startsWith("assets/") && !normalized.endsWith(".html")
        val headers = buildString {
            append("HTTP/1.1 200 OK\r\n")
            append("Content-Type: ").append(mimeTypeFor(normalized)).append("\r\n")
            append("Content-Length: ").append(bytes.size).append("\r\n")
            if (isHashedAsset) {
                append("Cache-Control: public, max-age=31536000, immutable\r\n")
            } else {
                append("Cache-Control: no-cache\r\n")
            }
            append("X-Content-Type-Options: nosniff\r\n")
            append("Referrer-Policy: no-referrer\r\n")
            append("X-Frame-Options: DENY\r\n")
            if (normalized.endsWith(".html")) {
                append("Content-Security-Policy: frame-src 'none'; object-src 'none'; base-uri 'self'\r\n")
            }
            append("X-Osmat-Auth-Mode: cookie-free-bearer\r\n")
            append(if (keepAlive) "Connection: keep-alive\r\nKeep-Alive: timeout=12, max=100\r\n\r\n" else "Connection: close\r\n\r\n")
        }.toByteArray(StandardCharsets.UTF_8)
        output.write(headers)
        if (!isHead) output.write(bytes)
        output.flush()
    }

    private fun readAsciiLine(input: InputStream, scratch: ByteArray): String? {
        var len = 0
        var overflow: ByteArrayOutputStream? = null
        while (true) {
            val b = input.read()
            if (b == -1) {
                if (len == 0 && overflow == null) return null
                return finishLine(scratch, len, overflow)
            }
            if (b == '\n'.code) {
                return finishLine(scratch, len, overflow)
            }
            if (overflow != null) {
                if (overflow.size() < 8_192) overflow.write(b)
            } else if (len < scratch.size) {
                scratch[len++] = b.toByte()
            } else {
                overflow = ByteArrayOutputStream(1024).apply {
                    write(scratch, 0, len)
                    write(b)
                }
            }
        }
    }

    private fun finishLine(scratch: ByteArray, len: Int, overflow: ByteArrayOutputStream?): String {
        if (overflow != null) {
            val raw = overflow.toByteArray()
            var end = raw.size
            while (end > 0 && raw[end - 1] == '\r'.code.toByte()) end--
            return String(raw, 0, end, StandardCharsets.UTF_8)
        }
        var end = len
        while (end > 0 && scratch[end - 1] == '\r'.code.toByte()) end--
        return String(scratch, 0, end, StandardCharsets.UTF_8)
    }

    fun decodeUrlPath(raw: String): String {
        if ('%' !in raw) {
            if ('\u0000' in raw) throw HttpProtocolException(400, "malformed_url_encoding")
            return raw
        }
        val out = ByteArrayOutputStream(raw.length)
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            if (ch == '%') {
                if (i + 2 >= raw.length) throw HttpProtocolException(400, "malformed_url_encoding")
                val hi = Character.digit(raw[i + 1], 16)
                val lo = Character.digit(raw[i + 2], 16)
                if (hi < 0 || lo < 0) throw HttpProtocolException(400, "malformed_url_encoding")
                val decodedByte = (hi shl 4) or lo
                if (decodedByte == 0) throw HttpProtocolException(400, "malformed_url_encoding")
                out.write(decodedByte)
                i += 3
            } else {
                if (ch == '\u0000') throw HttpProtocolException(400, "malformed_url_encoding")
                val utf8 = ch.toString().toByteArray(StandardCharsets.UTF_8)
                out.write(utf8, 0, utf8.size)
                i += 1
            }
        }
        return out.toString(StandardCharsets.UTF_8.name())
    }

    private fun validateRawPercentSequences(raw: String) {
        if ('\u0000' in raw) throw HttpProtocolException(400, "malformed_url_encoding")
        var i = 0
        while (i < raw.length) {
            if (raw[i] == '%') {
                if (i + 2 >= raw.length) throw HttpProtocolException(400, "malformed_url_encoding")
                val hi = Character.digit(raw[i + 1], 16)
                val lo = Character.digit(raw[i + 2], 16)
                if (hi < 0 || lo < 0 || (hi == 0 && lo == 0)) {
                    throw HttpProtocolException(400, "malformed_url_encoding")
                }
                i += 3
            } else {
                i += 1
            }
        }
    }

    fun stripQueryParam(rawQuery: String, paramName: String = "osmat_token"): String {
        val trimmed = rawQuery.trim().trimStart('?')
        if (trimmed.isEmpty()) return ""
        val kept = ArrayList<String>(4)
        for (pair in trimmed.split('&')) {
            if (pair.isEmpty()) continue
            val rawKey = pair.substringBefore('=')
            val decodedKey = runCatching { URLDecoder.decode(rawKey, StandardCharsets.UTF_8.name()) }.getOrDefault(rawKey)
            if (rawKey.equals(paramName, ignoreCase = true) || decodedKey.equals(paramName, ignoreCase = true)) {
                continue
            }
            kept.add(pair)
        }
        return kept.joinToString("&")
    }

    private fun parseQuery(raw: String): Map<String, String> {
        if (raw.isBlank()) return emptyMap()
        val map = LinkedHashMap<String, String>()
        try {
            for (pair in raw.split('&')) {
                if (pair.isEmpty()) continue
                val eq = pair.indexOf('=')
                if (eq > 0) {
                    val k = URLDecoder.decode(pair.substring(0, eq), StandardCharsets.UTF_8.name())
                    val v = URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8.name())
                    map[k] = v
                } else if (eq < 0) {
                    URLDecoder.decode(pair, StandardCharsets.UTF_8.name())
                }
            }
        } catch (_: IllegalArgumentException) {
            throw HttpProtocolException(400, "malformed_url_encoding")
        }
        return map
    }

    private fun mimeTypeFor(path: String): String = when (path.substringAfterLast('.', "").lowercase(Locale.US)) {
        "html" -> "text/html; charset=utf-8"
        "js", "mjs" -> "text/javascript; charset=utf-8"
        "css" -> "text/css; charset=utf-8"
        "json", "map" -> "application/json; charset=utf-8"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "webp" -> "image/webp"
        "jpg", "jpeg" -> "image/jpeg"
        "ico" -> "image/x-icon"
        "woff2" -> "font/woff2"
        "wasm" -> "application/wasm"
        else -> "application/octet-stream"
    }

    internal fun buildReplayGapErrorJson(
        runId: String,
        afterSeq: Long,
        sub: AndroidRunRegistry.SubscriptionResult,
    ): String = buildJsonObject {
        put("ok", false)
        put("error", "replay_gap")
        put("resyncRequired", true)
        put("runId", runId)
        put("afterSeq", afterSeq)
        sub.oldestRetainedSeq?.let { put("oldestRetainedSeq", it) }
        put("latestSeq", sub.latestSeq)
        put("finished", sub.finished)
        put(
            "message",
            "Requested cursor $afterSeq was evicted from run replay buffer; resync session state.",
        )
    }.toString()
}
