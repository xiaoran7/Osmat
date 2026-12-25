package dev.tanner.osmat.agenthub

import java.net.HttpURLConnection
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Abort-hook and cooperative cancellation helpers for [AgentHubGatewayClient].
 * Extracted so `AgentHubGatewayClient.kt` stays strictly `<= 800` lines while enabling
 * immediate `HttpURLConnection.disconnect()` on mid-flight cancel.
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
     * Registers `{ runCatching { conn.disconnect() } }` right after `openConnection` and
     * immediately re-checks [isCancelled]. Returns `false` if already cancelled (after disconnecting).
     */
    fun registerAbortableConnection(
        conn: HttpURLConnection,
        isCancelled: (() -> Boolean)?,
        onAbortableConnection: (((() -> Unit)?) -> Unit)?,
        abortedByHook: AtomicBoolean,
    ): Boolean {
        if (onAbortableConnection == null) return true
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

    fun clearAbortableConnection(onAbortableConnection: (((() -> Unit)?) -> Unit)?) {
        runCatching { onAbortableConnection?.invoke(null) }
    }
}
