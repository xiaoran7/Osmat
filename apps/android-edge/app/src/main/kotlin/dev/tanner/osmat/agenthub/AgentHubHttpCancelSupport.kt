package dev.tanner.osmat.agenthub

import dev.tanner.osmat.security.SecureConfigStore
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.cert.CertPathBuilderException
import java.security.cert.CertPathValidatorException
import java.security.cert.CertificateException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLKeyException
import javax.net.ssl.SSLPeerUnverifiedException

/**
 * Abort-hook and cooperative cancellation helpers for [AgentHubGatewayClient].
 * Extracted so `AgentHubGatewayClient.kt` stays strictly `<= 800` lines while enabling
 * immediate `HttpURLConnection.disconnect()` on mid-flight cancel and handover/config-switch GET abort.
 *
 * Author: Tanner
 */
internal object AgentHubHttpCancelSupport {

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
     * Combines caller cancellation with transport-generation invalidation strictly for idempotent
     * `GET` requests. Non-idempotent writes (`POST`/`PUT`/`DELETE`) never abort on handover.
     */
    fun effectiveCancelCheck(
        upperMethod: String,
        isCancelled: (() -> Boolean)?,
        activeGets: ActiveSseConnectionRegistry,
        transportGeneration: Long,
    ): (() -> Boolean)? {
        if (upperMethod != "GET") return isCancelled
        return { isCancelled?.invoke() == true || !activeGets.isGenerationCurrent(transportGeneration) }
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
    ): Boolean {
        if (onAbortableConnection == null) {
            if (isRequestCancelled(isCancelled, abortedByHook)) {
                abortedByHook.set(true)
                runCatching { conn.disconnect() }
                return false
            }
            return true
        }
        val abortHook: () -> Unit = {
            abortedByHook.set(true)
            runCatching { conn.disconnect() }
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

    fun buildFlightKey(targetUrl: String, cfg: SecureConfigStore.AgentHubGatewayConfig): String {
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
