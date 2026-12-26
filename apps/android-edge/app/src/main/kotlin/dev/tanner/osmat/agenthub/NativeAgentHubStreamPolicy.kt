package dev.tanner.osmat.agenthub

import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.concurrent.BlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToLong

/**
 * Pure policy helpers for [NativeAgentHubKeepAliveStream]:
 * - Loopback `/v3/remote/stream` query parsing (`after`, `epoch`)
 * - Upstream non-2xx HTTP status classification (3xx/401/403 pause, 400 cursor reset, 429/5xx disconnect + backoff)
 * - Shared numeric and RFC-1123 `Retry-After` parsing with bounded min/max clamps
 * - Short transient-disconnect grace window decisions
 *
 * Author: Tanner
 */
data class ParsedRelayQuery(
    val relayAllowed: Boolean,
    val afterCursor: String?,
    val requestedEpoch: String?,
)

sealed interface UpstreamHttpDirective {
    /** HTTP 401, 403: pause upstream retries until explicit `refreshConnection()`. */
    object PauseAuth : UpstreamHttpDirective

    /** HTTP 300..399: pause upstream retries until network recovery/handover or explicit `refreshConnection()`. */
    object PauseRedirect : UpstreamHttpDirective

    /** HTTP 400: clear cursor/epoch state and disconnect clients before retrying. */
    object ResetCursorAndRetry : UpstreamHttpDirective

    /** HTTP 429 and 500..599: disconnect clients immediately, then wait `retryAfterMs` or backoff. */
    data class DisconnectAndBackoff(val retryAfterMs: Long?) : UpstreamHttpDirective

    /** Other non-2xx responses: wake connect waiters and retry with exponential backoff. */
    object BackoffOnly : UpstreamHttpDirective
}

/**
 * Bounded per-client SSE queue that fails fast on overflow instead of evicting the oldest frame.
 * Once overflowed or invalidated, all subsequent producer inserts are rejected and a single
 * [closeSignal] sentinel is queued so the writer loop disconnects without advancing cursors past gaps.
 */
class FailFastSseQueue<T : Any>(
    private val queue: BlockingQueue<T>,
    private val closeSignal: T,
) {
    private val writeLock = Any()
    private val overflowed = AtomicBoolean(false)
    private val closed = AtomicBoolean(false)

    val isOverflowed: Boolean
        get() = overflowed.get()

    val isClosed: Boolean
        get() = closed.get()

    fun offerEvent(signal: T): Boolean = synchronized(writeLock) {
        if (overflowed.get() || closed.get()) return false
        if (queue.offer(signal)) return true
        overflowed.set(true)
        closed.set(true)
        queue.clear()
        queue.offer(closeSignal)
        false
    }

    fun offerControl(signal: T): Boolean = synchronized(writeLock) {
        if (overflowed.get() || closed.get()) return false
        queue.offer(signal)
    }

    fun close() {
        synchronized(writeLock) {
            if (overflowed.get() || closed.get()) return
            closed.set(true)
            queue.offer(closeSignal)
        }
    }

    fun invalidate() {
        synchronized(writeLock) {
            closed.set(true)
            queue.clear()
            queue.offer(closeSignal)
        }
    }

    fun poll(): T? = queue.poll()

    fun poll(timeout: Long, unit: TimeUnit): T? = queue.poll(timeout, unit)
}

object NativeAgentHubStreamPolicy {
    const val MIN_RETRY_AFTER_MS = 50L
    const val MAX_BACKGROUND_RETRY_AFTER_MS = 60_000L
    const val TRANSIENT_GRACE_WINDOW_MS = 4_000L

    fun parseRelayQuery(forwardQuery: String): ParsedRelayQuery {
        val trimmed = forwardQuery.trim().trimStart('?')
        if (trimmed.isEmpty()) return ParsedRelayQuery(true, null, null)
        var after: String? = null
        var epoch: String? = null
        for (pair in trimmed.split('&')) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val rawKey = if (eq >= 0) pair.substring(0, eq) else pair
            val rawVal = if (eq >= 0) pair.substring(eq + 1) else ""
            val key = runCatching { URLDecoder.decode(rawKey, StandardCharsets.UTF_8.name()) }.getOrNull()
                ?: return ParsedRelayQuery(false, null, null)
            val value = runCatching { URLDecoder.decode(rawVal, StandardCharsets.UTF_8.name()) }.getOrNull()
                ?: return ParsedRelayQuery(false, null, null)
            when (key) {
                "after" -> after = value.trim().takeIf { it.isNotEmpty() }
                "epoch" -> epoch = value.trim().takeIf { it.isNotEmpty() }
                else -> return ParsedRelayQuery(false, null, null)
            }
        }
        return ParsedRelayQuery(true, after, epoch)
    }

    private val NUMERIC_RETRY_AFTER_REGEX = Regex("^\\d+(?:\\.\\d+)?$")

    /**
     * Sanitizes a `Retry-After` header value for safe HTTP forwarding.
     * Strips CR/LF, trims whitespace, and accepts only non-negative numeric seconds or valid RFC-1123 HTTP-dates.
     */
    fun sanitizeRetryAfterHeader(raw: String?): String? {
        val cleaned = raw?.replace("\r", "")?.replace("\n", "")?.trim().orEmpty()
        if (cleaned.isEmpty()) return null
        if (NUMERIC_RETRY_AFTER_REGEX.matches(cleaned)) {
            val secs = cleaned.toDoubleOrNull()
            if (secs != null && secs.isFinite() && secs >= 0.0) return cleaned
        }
        val validDate = runCatching {
            ZonedDateTime.parse(cleaned, DateTimeFormatter.RFC_1123_DATE_TIME)
        }.isSuccess
        return if (validDate) cleaned else null
    }

    /**
     * Parses a numeric-seconds or RFC-1123 HTTP-date `Retry-After` header into milliseconds
     * clamped to `[minMs, maxMs]`. Returns `null` when absent or invalid.
     */
    fun parseRetryAfterMs(
        retryAfterHeader: String?,
        minMs: Long = MIN_RETRY_AFTER_MS,
        maxMs: Long = MAX_BACKGROUND_RETRY_AFTER_MS,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): Long? {
        val trimmed = retryAfterHeader?.trim()
        if (trimmed.isNullOrEmpty()) return null
        val secs = trimmed.toDoubleOrNull()
        if (secs != null && secs.isFinite() && secs >= 0.0) {
            val ms = (secs * 1000.0).coerceAtMost(maxMs.toDouble()).roundToLong()
            return ms.coerceIn(minMs, maxMs)
        }
        val parsedMs = runCatching {
            ZonedDateTime.parse(trimmed, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()
        }.getOrNull()
        if (parsedMs != null) {
            return (parsedMs - nowEpochMs).coerceIn(minMs, maxMs)
        }
        return null
    }

    fun classifyNon2xx(
        statusCode: Int,
        retryAfterHeader: String?,
        nowEpochMs: Long = System.currentTimeMillis(),
        maxRetryAfterMs: Long = MAX_BACKGROUND_RETRY_AFTER_MS,
    ): UpstreamHttpDirective = when {
        statusCode == 401 || statusCode == 403 -> {
            UpstreamHttpDirective.PauseAuth
        }
        statusCode in 300..399 -> {
            UpstreamHttpDirective.PauseRedirect
        }
        statusCode == 400 -> {
            UpstreamHttpDirective.ResetCursorAndRetry
        }
        statusCode == 429 || statusCode in 500..599 -> {
            val retryAfterMs = if (statusCode == 429 || statusCode == 503) {
                parseRetryAfterMs(
                    retryAfterHeader = retryAfterHeader,
                    minMs = MIN_RETRY_AFTER_MS,
                    maxMs = maxRetryAfterMs,
                    nowEpochMs = nowEpochMs,
                )
            } else {
                null
            }
            UpstreamHttpDirective.DisconnectAndBackoff(retryAfterMs)
        }
        else -> UpstreamHttpDirective.BackoffOnly
    }

    private val CURSOR_COMMENT_REGEX = Regex("^:\\s*cursor\\s+(\\d+)\\s*$")

    fun shouldDisconnectAfterTransientFailure(
        elapsedDisconnectedMs: Long,
        failedRetries: Int,
        graceWindowMs: Long = TRANSIENT_GRACE_WINDOW_MS,
    ): Boolean = failedRetries >= 1 || elapsedDisconnectedMs >= graceWindowMs

    fun remainingTransientGraceMs(
        elapsedDisconnectedMs: Long,
        graceWindowMs: Long = TRANSIENT_GRACE_WINDOW_MS,
    ): Long = (graceWindowMs - elapsedDisconnectedMs).coerceAtLeast(0L)

    fun jitteredDelayMs(baseMs: Long): Long = (baseMs * (0.5 + Math.random() * 0.5)).toLong()

    fun parseCursorComment(line: String): String? {
        val match = CURSOR_COMMENT_REGEX.matchEntire(line) ?: return null
        val cursor = match.groupValues[1]
        return cursor.takeIf { it.toLongOrNull()?.let { n -> n >= 0L } == true }
    }

    fun buildUpstreamStreamUrl(baseUrl: String, cursor: String?, epoch: String?): Pair<String, String?> {
        val cleanCursor = cursor?.trim()?.takeIf { it.isNotEmpty() } ?: return "$baseUrl/v3/remote/stream" to null
        val cleanEpoch = epoch?.trim()?.takeIf { it.isNotEmpty() }
        val encCursor = URLEncoder.encode(cleanCursor, StandardCharsets.UTF_8.name())
        val qs = if (cleanEpoch != null) {
            val encEpoch = URLEncoder.encode(cleanEpoch, StandardCharsets.UTF_8.name())
            "after=$encCursor&epoch=$encEpoch"
        } else {
            "after=$encCursor"
        }
        return "$baseUrl/v3/remote/stream?$qs" to cleanCursor
    }

    fun buildLoopbackSseResponseHeader(
        replayEpoch: String?,
        loopbackHost: String,
        boundPort: Int,
    ): ByteArray {
        val header = buildString {
            append("HTTP/1.1 200 OK\r\n")
            append("Content-Type: text/event-stream; charset=utf-8\r\n")
            append("Cache-Control: no-cache, no-transform\r\n")
            append("Connection: keep-alive\r\n")
            if (!replayEpoch.isNullOrBlank() && '\r' !in replayEpoch && '\n' !in replayEpoch) {
                append("X-AgentHub-Replay-Epoch: ").append(replayEpoch).append("\r\n")
            }
            append("Access-Control-Allow-Origin: http://").append(loopbackHost).append(':').append(boundPort).append("\r\n")
            append("\r\n")
        }
        return header.toByteArray(StandardCharsets.UTF_8)
    }

    fun selectReplayEvents(
        ring: List<NativeAgentHubKeepAliveStream.BufferedSseEvent>,
        afterCursor: String?,
        requestedEpoch: String?,
        currentEpoch: String?,
        ringEvicted: Boolean,
        lastNumericCursor: Long?,
        oldestRetainedCursor: Long?,
    ): List<NativeAgentHubKeepAliveStream.BufferedSseEvent>? {
        val reqEpoch = requestedEpoch?.trim()?.takeIf { it.isNotEmpty() }
        val curEpoch = currentEpoch?.trim()?.takeIf { it.isNotEmpty() }
        if (reqEpoch != null && curEpoch != null && reqEpoch != curEpoch) return null
        if (reqEpoch != null && curEpoch == null) return null

        val needle = afterCursor?.trim()?.takeIf { it.isNotEmpty() }
        if (needle == null) return if (ringEvicted) emptyList() else ring

        val needleNum = needle.toLongOrNull()
        if (needleNum == 0L) return if (ringEvicted) null else ring

        val matchIdx = ring.indexOfLast { evt ->
            evt.upstreamId == needle || (needleNum != null && evt.cursorValue == needleNum)
        }
        if (matchIdx >= 0) {
            return if (matchIdx + 1 >= ring.size) emptyList() else ring.subList(matchIdx + 1, ring.size)
        }

        if (needleNum == null) return null
        val latest = lastNumericCursor ?: return null
        if (needleNum > latest) return null
        if (needleNum == latest) return if (ring.isEmpty()) emptyList() else null

        val oldest = oldestRetainedCursor ?: return null
        if (needleNum < oldest) return null
        val firstAfterIdx = ring.indexOfFirst { it.cursorValue != null && it.cursorValue > needleNum }
        if (firstAfterIdx < 0) return null
        return ring.subList(firstAfterIdx, ring.size)
    }

    fun hasSequenceGap(
        lastSentSeq: Long,
        candidateSeq: Long,
        requireFromZero: Boolean = false,
    ): Boolean {
        if (candidateSeq <= lastSentSeq) return false
        if (!requireFromZero && lastSentSeq <= 0L) return false
        return candidateSeq != lastSentSeq + 1L
    }
}
