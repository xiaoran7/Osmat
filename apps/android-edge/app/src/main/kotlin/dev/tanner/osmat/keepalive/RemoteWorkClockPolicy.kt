package dev.tanner.osmat.keepalive

import android.os.SystemClock
import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Clock-isolated expiry policy for uncontrolled Codex desktop previews and poll interval helpers.
 * Never subtracts remote workstation timestamps from local wall clock time.
 * Author: Tanner
 */
internal const val CODEX_PREVIEW_LIFETIME_MS = 30 * 60_000L

internal fun resolveRemoteWorkPollDelayMs(
    status: Int,
    retryAfter: String?,
    fallbackIntervalMs: Long,
    nowEpochMs: Long = System.currentTimeMillis(),
): Long {
    if (status == 429 || status == 503) {
        NativeAgentHubStreamPolicy.parseRetryAfterMs(
            retryAfterHeader = retryAfter,
            minMs = NativeAgentHubStreamPolicy.MIN_RETRY_AFTER_MS,
            maxMs = NativeAgentHubStreamPolicy.MAX_RETRY_AFTER_MS,
            nowEpochMs = nowEpochMs,
        )?.let { return it }
    }
    return fallbackIntervalMs
}

internal fun nextRemoteWorkPollIntervalMs(
    currentIntervalMs: Long,
    hasActiveWork: Boolean,
    screenInteractive: Boolean,
    fcmActive: Boolean,
    persistentKeepAlive: Boolean,
    overlayVisible: Boolean = false,
): Long {
    val maxCap = if (!screenInteractive) RemoteWorkMonitor.SCREEN_OFF_MAX_MS else RemoteWorkMonitor.MAX_RETRY_MS
    if (!hasActiveWork) {
        val base = currentIntervalMs.coerceAtLeast(RemoteWorkMonitor.STATUS_CHECK_MS)
        return (base * 2).coerceAtMost(maxCap)
    }
    val shouldBackoff = !screenInteractive || (fcmActive && !persistentKeepAlive)
    if (!shouldBackoff) return RemoteWorkMonitor.STATUS_CHECK_MS
    val activeCap = if (screenInteractive && overlayVisible) RemoteWorkMonitor.OVERLAY_VISIBLE_MAX_MS else maxCap
    return if (currentIntervalMs < RemoteWorkMonitor.BACKOFF_INITIAL_MS) {
        RemoteWorkMonitor.BACKOFF_INITIAL_MS.coerceAtMost(activeCap)
    } else {
        (currentIntervalMs * 2).coerceAtMost(activeCap)
    }
}

internal fun shouldSkipRemoteWorkInFlightPollUpdate(
    requested: RemoteWork?,
    latest: RemoteWork,
    polled: RemoteWork,
): Boolean {
    if (!polled.active) return false
    val reqApproval = requested?.approval
    if (latest.approval != reqApproval) {
        if (polled.approval == reqApproval) return true
        if (latest.approval != null && polled.approval == null) return true
    }
    val reqQuestionId = requested?.questionId?.trim().orEmpty()
    val latestQuestionId = latest.questionId.trim()
    val polledQuestionId = polled.questionId.trim()
    if (latestQuestionId != reqQuestionId) {
        if (polledQuestionId == reqQuestionId) return true
        if (latestQuestionId.isNotEmpty() && polledQuestionId.isEmpty()) return true
    }
    return false
}

private fun JsonObject.positiveLong(name: String): Long =
    (get(name) as? JsonPrimitive)?.contentOrNull?.trim()?.toLongOrNull()?.takeIf { it > 0L } ?: 0L

internal fun computeRunnerLatestActivityMs(hello: JsonObject): Long {
    val discovery = hello["discovery"] as? JsonObject ?: return 0L
    val candidates = discovery["candidates"] as? JsonArray ?: return 0L
    var latest = 0L
    for (item in candidates) {
        val candidate = item as? JsonObject ?: continue
        val activity = candidate.positiveLong("last_activity_at_ms")
        if (activity > latest) latest = activity
        val subagents = candidate["subagents"] as? JsonArray ?: continue
        for (subItem in subagents) {
            val sub = subItem as? JsonObject ?: continue
            val subActivity = sub.positiveLong("last_activity_at_ms")
            if (subActivity > latest) latest = subActivity
        }
    }
    return latest
}

internal class DesktopPreviewExpiryTracker(
    private val nowMs: () -> Long = { SystemClock.elapsedRealtime() },
) {
    private data class Observation(
        val lastActivityAtMs: Long,
        val observedAtMs: Long,
        val expired: Boolean = false,
    )

    private val observations = HashMap<String, Observation>()

    @Synchronized
    fun isExpired(
        runnerId: String,
        providerSessionId: String,
        activityAtMs: Long,
        runnerLatestActivityMs: Long,
    ): Boolean {
        if (activityAtMs <= 0L) return false
        val now = nowMs()
        val key = "$runnerId::$providerSessionId"
        val prev = observations[key]
        val unchanged = prev != null && activityAtMs <= prev.lastActivityAtMs
        val trackedActivity = if (unchanged) prev.lastActivityAtMs else activityAtMs
        val observedAtMs = if (unchanged) prev.observedAtMs else now
        val wasExpired = unchanged && prev.expired
        val expiredByRunner = runnerLatestActivityMs > 0L &&
            runnerLatestActivityMs - activityAtMs >= CODEX_PREVIEW_LIFETIME_MS
        val expiredByClient = now - observedAtMs >= CODEX_PREVIEW_LIFETIME_MS
        val expiredNow = wasExpired || expiredByRunner || expiredByClient
        observations[key] = Observation(
            lastActivityAtMs = trackedActivity,
            observedAtMs = observedAtMs,
            expired = expiredNow,
        )
        return expiredNow
    }

    @Synchronized
    fun clear() {
        observations.clear()
    }
}
