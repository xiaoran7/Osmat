package dev.tanner.osmat.agenthub

/**
 * Screen-state-aware reconnect backoff and idle heartbeat timing policy for
 * [NativeAgentHubKeepAliveStream].
 *
 * Interactive (screen-on) keeps fast 1s..15s reconnect backoff and 10s idle heartbeats.
 * Screen-off relaxes reconnect backoff up to 120s (matching [dev.tanner.osmat.keepalive.RemoteWorkMonitor])
 * and idle heartbeats/unconfigured parking to 60s to reduce radio wakeups and battery drain.
 *
 * Author: Tanner
 */
class NativeAgentHubScreenBackoffPolicy(
    val initialBackoffMs: Long = INITIAL_BACKOFF_MS,
    val interactiveMaxBackoffMs: Long = MAX_BACKOFF_MS,
    val screenOffMaxBackoffMs: Long = SCREEN_OFF_MAX_BACKOFF_MS,
    val interactiveHeartbeatIntervalMs: Long = HEARTBEAT_INTERVAL_MS,
    val screenOffHeartbeatIntervalMs: Long = SCREEN_OFF_HEARTBEAT_INTERVAL_MS,
    val interactiveUnconfiguredIdleMs: Long = UNCONFIGURED_IDLE_MS,
    val screenOffUnconfiguredIdleMs: Long = SCREEN_OFF_UNCONFIGURED_IDLE_MS,
) {
    fun maxBackoffMs(screenInteractive: Boolean): Long =
        if (screenInteractive) interactiveMaxBackoffMs else screenOffMaxBackoffMs

    fun heartbeatIntervalMs(screenInteractive: Boolean): Long =
        if (screenInteractive) interactiveHeartbeatIntervalMs else screenOffHeartbeatIntervalMs

    fun unconfiguredIdleMs(screenInteractive: Boolean): Long =
        if (screenInteractive) interactiveUnconfiguredIdleMs else screenOffUnconfiguredIdleMs

    fun nextBackoffMs(currentBackoffMs: Long, screenInteractive: Boolean): Long {
        val cap = maxBackoffMs(screenInteractive).coerceAtLeast(initialBackoffMs)
        val base = currentBackoffMs.coerceAtLeast(initialBackoffMs)
        return (base * 2L).coerceAtMost(cap)
    }

    fun clampRetryAfterMs(retryAfterMs: Long, screenInteractive: Boolean): Long {
        val minMs = NativeAgentHubStreamPolicy.MIN_RETRY_AFTER_MS
        val maxMs = maxBackoffMs(screenInteractive).coerceAtLeast(minMs)
        return retryAfterMs.coerceIn(minMs, maxMs)
    }

    fun retryDelayMs(
        currentBackoffMs: Long,
        retryAfterMs: Long?,
        screenInteractive: Boolean,
        jitterFn: (Long) -> Long = NativeAgentHubStreamPolicy::jitteredDelayMs,
    ): Long {
        if (retryAfterMs != null) {
            return clampRetryAfterMs(retryAfterMs, screenInteractive)
        }
        val bounded = currentBackoffMs.coerceIn(
            initialBackoffMs,
            maxBackoffMs(screenInteractive).coerceAtLeast(initialBackoffMs),
        )
        return jitterFn(bounded)
    }

    fun advanceBackoffMs(
        currentBackoffMs: Long,
        screenInteractive: Boolean,
        resetRequested: Boolean,
    ): Long = if (resetRequested) initialBackoffMs else nextBackoffMs(currentBackoffMs, screenInteractive)

    companion object {
        const val INITIAL_BACKOFF_MS = 1_000L
        const val MAX_BACKOFF_MS = 15_000L
        const val SCREEN_OFF_MAX_BACKOFF_MS = 120_000L
        const val HEARTBEAT_INTERVAL_MS = 10_000L
        const val SCREEN_OFF_HEARTBEAT_INTERVAL_MS = 60_000L
        const val UNCONFIGURED_IDLE_MS = 10_000L
        const val SCREEN_OFF_UNCONFIGURED_IDLE_MS = 60_000L
    }
}
