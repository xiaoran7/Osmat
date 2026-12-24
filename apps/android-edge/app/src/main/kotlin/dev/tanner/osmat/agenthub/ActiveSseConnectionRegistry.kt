package dev.tanner.osmat.agenthub

import java.net.HttpURLConnection
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap

/**
 * Thread-safe registry tracking active direct SSE [HttpURLConnection] instances opened by
 * [AgentHubGatewayClient.proxySseStream] so network handovers, account switches, and loopback
 * shutdowns can disconnect stale sockets immediately instead of waiting for read timeout expiry.
 *
 * Author: Tanner
 */
internal class ActiveSseConnectionRegistry {

    private val activeConnections: MutableSet<HttpURLConnection> =
        Collections.newSetFromMap(ConcurrentHashMap())

    val activeCount: Int
        get() = activeConnections.size

    fun register(connection: HttpURLConnection) {
        activeConnections.add(connection)
    }

    fun unregister(connection: HttpURLConnection?) {
        if (connection != null) {
            activeConnections.remove(connection)
        }
    }

    fun disconnectAll(): Int {
        val snapshot = activeConnections.toList()
        if (snapshot.isEmpty()) return 0
        var disconnected = 0
        for (conn in snapshot) {
            if (activeConnections.remove(conn)) {
                runCatching { conn.disconnect() }
                disconnected += 1
            }
        }
        return disconnected
    }
}
