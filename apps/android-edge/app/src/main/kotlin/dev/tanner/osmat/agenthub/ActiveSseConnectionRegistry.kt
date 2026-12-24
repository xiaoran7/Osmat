package dev.tanner.osmat.agenthub

import java.net.HttpURLConnection

/**
 * Thread-safe registry tracking active direct SSE [HttpURLConnection] instances opened by
 * [AgentHubGatewayClient.proxySseStream] so network handovers, account switches, and loopback
 * shutdowns can disconnect stale sockets immediately and reject delayed registrations created
 * before an invalidation boundary.
 *
 * Author: Tanner
 */
internal class ActiveSseConnectionRegistry {

    private val lock = Any()
    private val activeConnections = LinkedHashSet<HttpURLConnection>()

    @Volatile
    private var generation: Long = 0L

    val activeCount: Int
        get() = synchronized(lock) { activeConnections.size }

    fun currentGeneration(): Long = generation

    fun isGenerationCurrent(expectedGeneration: Long): Boolean = generation == expectedGeneration

    fun registerIfCurrent(connection: HttpURLConnection, expectedGeneration: Long): Boolean {
        synchronized(lock) {
            if (generation != expectedGeneration) return false
            activeConnections.add(connection)
            return true
        }
    }

    fun unregister(connection: HttpURLConnection?) {
        if (connection == null) return
        synchronized(lock) {
            activeConnections.remove(connection)
        }
    }

    fun disconnectAll(): Int {
        val snapshot = synchronized(lock) {
            generation += 1L
            if (activeConnections.isEmpty()) {
                emptyList()
            } else {
                activeConnections.toList().also { activeConnections.clear() }
            }
        }
        for (conn in snapshot) {
            runCatching { conn.disconnect() }
        }
        return snapshot.size
    }
}
