package dev.tanner.osmat.keepalive

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import java.util.concurrent.ConcurrentHashMap

internal class LoopbackHistoryReads(private val client: AgentHubGatewayClient) {
    private class Read {
        @Volatile var cancelled = false
        @Volatile var disconnect: (() -> Unit)? = null
    }

    private val pending = ConcurrentHashMap<String, Read>()
    private val detail = Regex("/v3/remote/sessions/[^/]+/[^/]+")

    fun cancel(id: String) {
        val read = pending[id] ?: return
        read.cancelled = true
        read.disconnect?.invoke()
    }

    fun proxy(method: String, path: String, body: String?, id: String): AgentHubGatewayClient.GatewayCallResult {
        val endpoint = path.substringBefore('?')
        if (method != "GET" || (endpoint != "/v3/remote/events" && !detail.matches(endpoint)) ||
            path.substringAfter('?', "").contains("wait_ms=", ignoreCase = true)
        ) return client.proxyJson(method, path, body)
        val read = Read()
        if (id.isNotEmpty() && pending.putIfAbsent(id, read) != null) {
            return AgentHubGatewayClient.GatewayCallResult(false, 409, """{"error":"DUPLICATE_HISTORY_READ"}""")
        }
        try {
            return client.proxyJson(
                method, path, body, readTimeoutMs = 18_000, allowRetry = false,
                isCancelled = { read.cancelled }, onAbortableConnection = { read.disconnect = it },
            )
        } finally {
            if (id.isNotEmpty()) pending.remove(id, read)
        }
    }
}
