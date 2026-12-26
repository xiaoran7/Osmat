package dev.tanner.osmat.agenthub

/**
 * Screen-state-aware power and error-backoff policy for [MobileNodeRelayWorker].
 *
 * Interactive (screen-on) keeps 4s..30s error backoff and active heartbeat/long-poll cadence.
 * Screen-off pauses idle relay polling and caps screen-off error backoff at 120s
 * (matching [NativeAgentHubScreenBackoffPolicy]) to eliminate unnecessary overnight radio wakeups.
 *
 * Author: Tanner
 */
class MobileNodeRelayPowerPolicy(
    val initialErrorBackoffMs: Long = INITIAL_ERROR_BACKOFF_MS,
    val interactiveMaxErrorBackoffMs: Long = INTERACTIVE_MAX_ERROR_BACKOFF_MS,
    val screenOffMaxErrorBackoffMs: Long = SCREEN_OFF_MAX_ERROR_BACKOFF_MS,
) {
    fun shouldPauseRelay(screenInteractive: Boolean): Boolean = !screenInteractive

    fun maxErrorBackoffMs(screenInteractive: Boolean): Long =
        if (screenInteractive) interactiveMaxErrorBackoffMs else screenOffMaxErrorBackoffMs

    fun nextErrorBackoffMs(currentBackoffMs: Long, screenInteractive: Boolean): Long {
        val cap = maxErrorBackoffMs(screenInteractive).coerceAtLeast(initialErrorBackoffMs)
        val base = currentBackoffMs.coerceAtLeast(initialErrorBackoffMs)
        return (base * 2L).coerceAtMost(cap)
    }

    fun advanceErrorBackoffMs(
        currentBackoffMs: Long,
        screenInteractive: Boolean,
        resetRequested: Boolean,
    ): Long = if (resetRequested) initialErrorBackoffMs else nextErrorBackoffMs(currentBackoffMs, screenInteractive)

    companion object {
        const val INITIAL_ERROR_BACKOFF_MS = 4_000L
        const val INTERACTIVE_MAX_ERROR_BACKOFF_MS = 30_000L
        const val SCREEN_OFF_MAX_ERROR_BACKOFF_MS = 120_000L
    }
}
