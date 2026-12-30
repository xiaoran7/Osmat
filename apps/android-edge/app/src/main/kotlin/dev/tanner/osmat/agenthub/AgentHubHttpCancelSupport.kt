package dev.tanner.osmat.agenthub

import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.security.SecureConfigStore
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.cert.CertPathBuilderException
import java.security.cert.CertPathValidatorException
import java.security.cert.CertificateException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLKeyException
import javax.net.ssl.SSLPeerUnverifiedException

/**
 * Abort-hook, first-byte watchdog, and bounded body-reader helpers for [AgentHubGatewayClient].
 * Extracted so `AgentHubGatewayClient.kt` stays strictly `<= 800` lines while enabling
 * immediate `HttpURLConnection.disconnect()` on mid-flight cancel, pre-header stalls, and slow-drip reads.
 *
 * Author: Tanner
 */
internal object AgentHubHttpCancelSupport {

    const val DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
    const val DEFAULT_MAX_LOGIN_RESPONSE_BYTES = 1 * 1024 * 1024

    class ResponseBodyTooLargeException(val maxBytes: Int) :
        IOException("Upstream response body exceeded $maxBytes bytes limit")

    private val watchdogThreadSeq = AtomicInteger(0)
    private val watchdogExecutor = ScheduledThreadPoolExecutor(1) { runnable ->
        Thread(runnable, "osmat-http-watchdog-${watchdogThreadSeq.incrementAndGet()}").apply { isDaemon = true }
    }.apply {
        removeOnCancelPolicy = true
        setKeepAliveTime(30L, TimeUnit.SECONDS)
        allowCoreThreadTimeOut(true)
    }

    private fun armDisconnectWatchdog(
        conn: HttpURLConnection,
        timeoutMs: Long,
        completed: AtomicBoolean,
        timedOut: AtomicBoolean,
    ): ScheduledFuture<*>? {
        if (timeoutMs <= 0L) return null
        return watchdogExecutor.schedule(
            {
                if (completed.compareAndSet(false, true)) {
                    timedOut.set(true)
                    runCatching { conn.disconnect() }
                }
            },
            timeoutMs,
            TimeUnit.MILLISECONDS,
        )
    }

    /**
     * Reads a valid HTTP status code (`>= 100`) while arming a cancellable [timeoutMs] first-byte
     * watchdog that calls `conn.disconnect()` if response headers do not arrive in time.
     * The watchdog is always cancelled in `finally` before returning.
     */
    fun readResponseCodeWithWatchdog(
        conn: HttpURLConnection,
        timeoutMs: Long,
        isCancelled: (() -> Boolean)? = null,
    ): Int {
        val completed = AtomicBoolean(false)
        val timedOut = AtomicBoolean(false)
        val watchdog = armDisconnectWatchdog(conn, timeoutMs, completed, timedOut)
        return try {
            val code = LoopbackHttpSupport.readResponseCodeSafely(conn) {
                timedOut.get() || isRequestCancelled(isCancelled)
            }
            if (timedOut.get() && !isRequestCancelled(isCancelled)) {
                throw SocketTimeoutException("Upstream response headers exceeded ${timeoutMs}ms first-byte deadline")
            }
            if (code < 100) {
                throw IOException("Upstream closed before HTTP status (code=$code)")
            }
            code
        } catch (e: IOException) {
            if (timedOut.get() && !isRequestCancelled(isCancelled)) {
                throw SocketTimeoutException("Upstream response headers exceeded ${timeoutMs}ms first-byte deadline").apply {
                    initCause(e)
                }
            }
            throw e
        } finally {
            completed.set(true)
            watchdog?.cancel(false)
        }
    }

    fun isRequestCancelled(
        isCancelled: (() -> Boolean)?,
        abortedByHook: AtomicBoolean? = null,
    ): Boolean = abortedByHook?.get() == true || isCancelled?.invoke() == true || Thread.currentThread().isInterrupted

    fun clientAbortedResult(preSend: Boolean = false): AgentHubGatewayClient.GatewayCallResult = AgentHubGatewayClient.GatewayCallResult(
        ok = false,
        status = 499,
        bodyJson = if (preSend) {
            """{"ok":false,"error":"CLIENT_ABORTED","code":"CLIENT_ABORTED","pre_send_abort":true,"message":"Request cancelled by caller."}"""
        } else {
            """{"ok":false,"error":"CLIENT_ABORTED","code":"CLIENT_ABORTED","message":"Request cancelled by caller."}"""
        },
    )

    fun sleepWithCancel(delayMs: Long, isCancelled: (() -> Boolean)?): Boolean {
        var remaining = delayMs
        while (remaining > 0L) {
            if (isRequestCancelled(isCancelled)) return false
            val step = minOf(remaining, 50L)
            try {
                Thread.sleep(step)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return false
            }
            remaining -= step
        }
        return !isRequestCancelled(isCancelled)
    }

    /**
     * Combines caller cancellation with account-generation fencing for all methods and
     * transport-generation invalidation strictly for idempotent `GET` requests.
     * Non-idempotent writes (`POST`/`PUT`/`DELETE`) never abort on network handover,
     * but do abort when `accountGeneration` changes.
     */
    fun effectiveCancelCheck(
        upperMethod: String,
        isCancelled: (() -> Boolean)?,
        activeGets: ActiveSseConnectionRegistry,
        transportGeneration: Long,
        currentAccountGen: () -> Long,
        requestAccountGen: Long,
    ): () -> Boolean {
        if (upperMethod != "GET") {
            return { isCancelled?.invoke() == true || currentAccountGen() != requestAccountGen }
        }
        return {
            isCancelled?.invoke() == true ||
                currentAccountGen() != requestAccountGen ||
                !activeGets.isGenerationCurrent(transportGeneration)
        }
    }

    /**
     * Checks cancellation and account generation right before writing a request body so
     * `POST`/`PUT` calls abort pre-send without transmitting stale credentials.
     */
    fun writeBodyIfNotCancelled(
        conn: HttpURLConnection,
        requestBody: String,
        isCancelled: (() -> Boolean)?,
        abortedByHook: AtomicBoolean,
    ): Boolean {
        if (isRequestCancelled(isCancelled, abortedByHook)) {
            abortedByHook.set(true)
            runCatching { conn.disconnect() }
            return false
        }
        conn.outputStream.use { it.write(requestBody.toByteArray(StandardCharsets.UTF_8)) }
        return true
    }

    /**
     * Discards a completed response if the account generation changed (for all methods, including
     * `POST`/`PUT`/`DELETE`) or if a `GET` request was cancelled or invalidated by transport handover.
     */
    fun fenceCompletedResult(
        upperMethod: String,
        result: AgentHubGatewayClient.GatewayCallResult,
        currentAccountGen: Long,
        requestAccountGen: Long,
        effectiveCancelled: (() -> Boolean)?,
        abortedByHook: AtomicBoolean,
    ): AgentHubGatewayClient.GatewayCallResult {
        if (currentAccountGen != requestAccountGen) {
            return clientAbortedResult()
        }
        if (upperMethod == "GET" && isRequestCancelled(effectiveCancelled, abortedByHook)) {
            return clientAbortedResult()
        }
        return result
    }

    /**
     * Registers `{ runCatching { conn.disconnect() } }` right after `openConnection` and
     * immediately re-checks [isCancelled]. Returns `false` if already cancelled (after disconnecting).
     */
    fun registerAbortableConnection(
        conn: HttpURLConnection,
        isCancelled: (() -> Boolean)?,
        onAbortableConnection: (((() -> Unit)?) -> Unit)?,
        abortedByHook: AtomicBoolean,
        requestFinished: AtomicBoolean? = null,
    ): Boolean {
        if (onAbortableConnection == null) {
            if (isRequestCancelled(isCancelled, abortedByHook)) {
                abortedByHook.set(true)
                runCatching { conn.disconnect() }
                return false
            }
            return true
        }
        val retryScheduled = AtomicBoolean(false)
        val abortHook: () -> Unit = {
            abortedByHook.set(true)
            runCatching { conn.disconnect() }
            if (requestFinished != null && !requestFinished.get() && retryScheduled.compareAndSet(false, true)) {
                Thread({
                    for (i in 0 until 10) {
                        if (requestFinished.get()) break
                        try {
                            Thread.sleep(25L)
                        } catch (_: InterruptedException) {
                            break
                        }
                        if (requestFinished.get()) break
                        runCatching { conn.disconnect() }
                    }
                }, "osmat-http-abort-retry").apply { isDaemon = true; start() }
            }
        }
        onAbortableConnection.invoke(abortHook)
        if (isRequestCancelled(isCancelled, abortedByHook)) {
            abortHook()
            return false
        }
        return true
    }

    /**
     * Registers idempotent `GET` connections in [activeGets] fenced by [transportGeneration],
     * then delegates to [registerAbortableConnection].
     */
    fun registerGetAndAbortHook(
        upperMethod: String,
        conn: HttpURLConnection,
        activeGets: ActiveSseConnectionRegistry,
        transportGeneration: Long,
        isCancelled: (() -> Boolean)?,
        onAbortableConnection: (((() -> Unit)?) -> Unit)?,
        abortedByHook: AtomicBoolean,
    ): Boolean {
        if (upperMethod == "GET" && !activeGets.registerIfCurrent(conn, transportGeneration)) {
            abortedByHook.set(true)
            runCatching { conn.disconnect() }
            return false
        }
        return registerAbortableConnection(conn, isCancelled, onAbortableConnection, abortedByHook)
    }

    fun clearAbortableConnection(onAbortableConnection: (((() -> Unit)?) -> Unit)?) {
        runCatching { onAbortableConnection?.invoke(null) }
    }

    /**
     * Reads UTF-8 response body text while enforcing [maxBytes], an optional total wall-clock
     * [maxDurationMs] deadline (paired with a disconnect watchdog on [conn]), and cooperative
     * [isCancelled] checks so slow-drip or oversized responses abort cleanly without pinning threads.
     */
    fun readTextWithCancel(
        stream: InputStream?,
        isCancelled: (() -> Boolean)?,
        conn: HttpURLConnection? = null,
        maxDurationMs: Long? = null,
        maxBytes: Int = DEFAULT_MAX_RESPONSE_BYTES,
    ): String {
        if (stream == null) return ""
        val effectiveMaxBytes = maxBytes.coerceAtLeast(1)
        val deadlineNanos = maxDurationMs?.takeIf { it > 0L }?.let {
            System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(it)
        }
        val completed = AtomicBoolean(false)
        val timedOut = AtomicBoolean(false)
        val watchdog = if (conn != null && maxDurationMs != null && maxDurationMs > 0L) {
            armDisconnectWatchdog(conn, maxDurationMs, completed, timedOut)
        } else {
            null
        }
        val out = ByteArrayOutputStream()
        val buf = ByteArray(4096)
        var totalBytes = 0
        try {
            stream.use { input ->
                while (true) {
                    if (isRequestCancelled(isCancelled)) throw IOException("Request cancelled")
                    if (deadlineNanos != null && System.nanoTime() >= deadlineNanos) {
                        throw SocketTimeoutException("Upstream response body exceeded ${maxDurationMs}ms total deadline")
                    }
                    val n = input.read(buf)
                    if (n < 0) break
                    if (n > 0) {
                        totalBytes += n
                        if (totalBytes > effectiveMaxBytes) {
                            throw ResponseBodyTooLargeException(effectiveMaxBytes)
                        }
                        out.write(buf, 0, n)
                    }
                    if (isRequestCancelled(isCancelled)) throw IOException("Request cancelled")
                    if (deadlineNanos != null && System.nanoTime() >= deadlineNanos) {
                        throw SocketTimeoutException("Upstream response body exceeded ${maxDurationMs}ms total deadline")
                    }
                }
            }
            return out.toString(StandardCharsets.UTF_8.name())
        } catch (e: IOException) {
            if (isRequestCancelled(isCancelled)) throw IOException("Request cancelled", e)
            if (timedOut.get()) {
                throw SocketTimeoutException("Upstream response body exceeded ${maxDurationMs}ms total deadline").apply {
                    initCause(e)
                }
            }
            throw e
        } finally {
            completed.set(true)
            watchdog?.cancel(false)
        }
    }

    /**
     * Removes all pending coalesced `GET` entries and completes their futures with `CLIENT_ABORTED`
     * so waiting `existing.get()` callers unblock immediately without falling back to stale retries.
     */
    fun abortInFlightGets(
        inFlightGets: ConcurrentHashMap<String, CompletableFuture<AgentHubGatewayClient.GatewayCallResult>>,
    ): Int {
        var aborted = 0
        val abortedResult = clientAbortedResult()
        val it = inFlightGets.entries.iterator()
        while (it.hasNext()) {
            val entry = it.next()
            if (inFlightGets.remove(entry.key, entry.value) && entry.value.complete(abortedResult)) {
                aborted += 1
            }
        }
        return aborted
    }

    private const val HEX_CHARS = "0123456789abcdef"

    fun buildFlightKey(
        targetUrl: String,
        cfg: SecureConfigStore.AgentHubGatewayConfig,
        transportGeneration: Long = 0L,
        accountGeneration: Long = 0L,
    ): String {
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update(targetUrl.toByteArray(StandardCharsets.UTF_8))
        digest.update(0)
        digest.update(cfg.token.toByteArray(StandardCharsets.UTF_8))
        digest.update(0)
        digest.update(cfg.cookie.toByteArray(StandardCharsets.UTF_8))
        digest.update(0)
        digest.update(cfg.cfClientId.toByteArray(StandardCharsets.UTF_8))
        digest.update(0)
        digest.update(cfg.cfClientSecret.toByteArray(StandardCharsets.UTF_8))
        digest.update(0)
        digest.update(transportGeneration.toString().toByteArray(StandardCharsets.UTF_8))
        digest.update(0)
        digest.update(accountGeneration.toString().toByteArray(StandardCharsets.UTF_8))
        val bytes = digest.digest()
        val sb = StringBuilder(32)
        for (i in 0 until 16) {
            val b = bytes[i].toInt() and 0xff
            sb.append(HEX_CHARS[b ushr 4])
            sb.append(HEX_CHARS[b and 0x0f])
        }
        return sb.toString()
    }

    fun isNonRecoverableSslException(err: Throwable): Boolean {
        var cur: Throwable? = err
        var depth = 0
        var hasHandshake = false
        while (cur != null && depth < 8) {
            if (cur is SSLPeerUnverifiedException || cur is SSLKeyException) return true
            if (cur is SSLHandshakeException) hasHandshake = true
            if (hasHandshake && (cur is CertificateException || cur is CertPathValidatorException || cur is CertPathBuilderException)) {
                return true
            }
            cur = cur.cause
            depth += 1
        }
        return false
    }

    fun isSocketTimeoutException(err: Throwable): Boolean {
        var cur: Throwable? = err
        var depth = 0
        while (cur != null && depth < 5) {
            if (cur is SocketTimeoutException) return true
            cur = cur.cause
            depth += 1
        }
        return false
    }
}
