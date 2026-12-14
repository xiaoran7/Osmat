package dev.tanner.osmat.keepalive

/**
 * Deterministic state machine guarding Android 12+/14+ ForegroundService transitions
 * against `ForegroundServiceDidNotStartInTimeException` when a stop arrives before
 * `onStartCommand` has completed `startForeground(...)`, with bounded timeout recovery
 * if the OS drops or suppresses `onStartCommand`.
 *
 * Author: Tanner
 */
class KeepAliveStateLatch(
    private val startTimeoutMs: Long = DEFAULT_START_TIMEOUT_MS,
    private val clockMs: () -> Long = System::currentTimeMillis,
) {

    data class Snapshot(
        val isStarting: Boolean,
        val isRunning: Boolean,
        val stopRequested: Boolean,
    )

    private var isStarting: Boolean = false
    private var isRunning: Boolean = false
    private var stopRequested: Boolean = false
    private var startRequestedAtMs: Long = 0L

    private fun expireStaleStartLocked() {
        if (isStarting && startTimeoutMs > 0L && (clockMs() - startRequestedAtMs) > startTimeoutMs) {
            isStarting = false
            stopRequested = false
            startRequestedAtMs = 0L
        }
    }

    /**
     * Marks a start intent. Returns `true` iff the caller must invoke `startForegroundService(...)`.
     * Duplicate starts while already starting or running clear any deferred stop and return `false`.
     */
    @Synchronized
    fun requestStart(): Boolean {
        expireStaleStartLocked()
        if (isStarting || isRunning) {
            stopRequested = false
            return false
        }
        isStarting = true
        stopRequested = false
        startRequestedAtMs = clockMs()
        return true
    }

    /**
     * Called immediately after `ServiceCompat.startForeground(...)` inside `onStartCommand`.
     * Returns `true` if the service should remain running, or `false` if a stop was requested
     * while the start was in flight (meaning caller should now safely call `stopSelf`).
     */
    @Synchronized
    fun onForegroundEntered(): Boolean {
        isStarting = false
        startRequestedAtMs = 0L
        if (stopRequested) {
            isRunning = false
            stopRequested = false
            return false
        }
        isRunning = true
        return true
    }

    /**
     * Requests stopping the service.
     * - If `isStarting` is true (`startForeground` has not executed yet), records `stopRequested = true`
     *   and returns `false` so caller does NOT call `stopService` prematurely.
     * - If `isRunning` is true, transitions to stopped and returns `true` so caller stops immediately.
     */
    @Synchronized
    fun requestStop(): Boolean {
        expireStaleStartLocked()
        if (isStarting) {
            stopRequested = true
            return false
        }
        if (isRunning) {
            isRunning = false
            stopRequested = false
            return true
        }
        return false
    }

    @Synchronized
    fun onDestroyed() {
        isStarting = false
        isRunning = false
        stopRequested = false
        startRequestedAtMs = 0L
    }

    @Synchronized
    fun snapshot(): Snapshot {
        expireStaleStartLocked()
        return Snapshot(
            isStarting = isStarting,
            isRunning = isRunning,
            stopRequested = stopRequested,
        )
    }

    companion object {
        const val DEFAULT_START_TIMEOUT_MS = 10_000L
    }
}
