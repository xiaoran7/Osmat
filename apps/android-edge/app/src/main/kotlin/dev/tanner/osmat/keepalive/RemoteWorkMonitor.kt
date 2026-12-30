package dev.tanner.osmat.keepalive

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.MobileNodeRelayWorker
import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

@Serializable
internal data class RemoteWork(
    val runnerId: String = "",
    val hubSessionId: String = "",
    val turnId: String = "",
    val startedAtMs: Long = 0,
    val title: String = "",
    val step: String = "",
    val state: String = "",
    val start: Boolean = false,
    val reset: Boolean = false,
    val desktopSessionId: String = "",
    val deviceName: String = "",
    val agent: String = "",
    val steps: List<OsmatWorkOverlayManager.OverlayStep> = emptyList(),
    val completedSteps: Int = 0,
    val totalSteps: Int = 0,
    val activityAtMs: Long = 0,
    val approval: WorkApproval? = null,
    val questionId: String = "",
    val notifyOnFinish: Boolean = true,
    val reconnecting: Boolean = false,
    val pausedMs: Long = 0,
) {
    val key get() = "ah:$runnerId::$hubSessionId"
    val effectiveApprovalTurnId get() = turnId.trim().ifEmpty { approval?.turnId?.trim().orEmpty() }
    val overlayId get() = "$key:$startedAtMs"
    val timerStartedAtMs get() = if (running && !reconnecting && startedAtMs > 0) startedAtMs + pausedMs else 0L
    val waiting get() = state == "waiting" || state == "waiting_input"
    val running get() = state == "running"
    val active get() = running || waiting
    val completed get() = state in setOf("idle", "completed", "done")
    val failed get() = state == "error" || state == "failed"
    val stopped get() = state in setOf("interrupted", "stopped", "cancelled", "canceled", "exited", "terminated", "releasing_control")

    fun matchesTurn(otherTurn: String) = turnId.isBlank() || otherTurn.isBlank() || turnId == otherTurn

    fun matchesPushTurn(turn: String) = turn.isBlank() || effectiveApprovalTurnId.isEmpty() || effectiveApprovalTurnId == turn

    fun matchesSessionKey(sessionKey: String): Boolean = matchesAgentHubSessionKey(key, sessionKey)
}

internal class RemoteWorkMonitor(
    private val onChange: (RemoteWork?) -> Unit,
    private val onFinish: (RemoteWork) -> Unit,
    private val dismissed: Set<String> = emptySet(),
    private val isScreenInteractive: () -> Boolean = { true },
    private val isFcmActive: () -> Boolean = { false },
    private val isPersistentKeepAlive: () -> Boolean = { OsmatNotificationHelper.DEFAULT_PERSISTENT_KEEPALIVE },
    private val isOverlayVisible: () -> Boolean = { false },
    private val onApproval: (RemoteWork, WorkApproval) -> Boolean = { _, _ -> true },
    private val onQuestion: (RemoteWork, String) -> Boolean = { _, _ -> true },
    private val onRetractNotification: (Int) -> Unit = {},
    scope: CoroutineScope? = null,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    internal val previewExpiryTracker: DesktopPreviewExpiryTracker = DesktopPreviewExpiryTracker(),
    private val pollGateway: (AgentHubGatewayClient, Map<String, RemoteWork>) -> GatewayPollResult = { gateway, requested ->
        defaultPollGateway(gateway, requested, previewExpiryTracker)
    },
) {
    internal data class GatewayPollResult(
        val status: Int,
        val updates: List<RemoteWork>,
        val retryAfter: String? = null,
    )

    private val monitorScope: CoroutineScope by lazy { scope ?: defaultScope() }
    private val watching = linkedMapOf<String, RemoteWork>()
    private val notifiedApprovalIds = linkedSetOf<String>()
    private val notifiedQuestionIds = linkedSetOf<String>()
    private var checkJob: Job? = null
    private var refreshJob: Job? = null
    private var client: AgentHubGatewayClient? = null
    private var background = false
    private var networkAvailable = true
    private var slowCheck = false
    private var pollIntervalMs = STATUS_CHECK_MS
    private var lastScreenInteractive = true

    fun isWatching(id: String) = watching.values.any { it.overlayId == id }

    internal fun currentPollIntervalMs(): Long = pollIntervalMs

    internal fun resetBackoff() {
        pollIntervalMs = STATUS_CHECK_MS
    }

    internal fun advancePollInterval(): Long {
        val interactive = isScreenInteractive()
        if (interactive != lastScreenInteractive) {
            pollIntervalMs = STATUS_CHECK_MS
            lastScreenInteractive = interactive
        }
        val next = nextPollIntervalMs(
            currentIntervalMs = pollIntervalMs,
            hasActiveWork = watching.values.any { it.active },
            screenInteractive = interactive,
            fcmActive = isFcmActive(),
            persistentKeepAlive = isPersistentKeepAlive(),
            overlayVisible = isOverlayVisible(),
        )
        pollIntervalMs = next
        return next
    }

    fun onScreenInteractiveChanged(interactive: Boolean) {
        val changed = interactive != lastScreenInteractive
        lastScreenInteractive = interactive
        if (!changed) return
        resetBackoff()
        if (interactive && checkJob?.isActive == true) {
            checkJob?.cancel()
            checkJob = null
            sync()
        }
    }

    fun bind(gateway: AgentHubGatewayClient?) {
        client = gateway
        networkAvailable = true
        if (gateway == null) {
            watching.clear()
            notifiedApprovalIds.clear()
            notifiedQuestionIds.clear()
            previewExpiryTracker.clear()
            refreshJob?.cancel()
            refreshJob = null
        }
        sync()
    }

    fun resetForAccountSwitch() {
        val previousEntries = watching.values.toList()
        watching.clear()
        notifiedApprovalIds.clear()
        notifiedQuestionIds.clear()
        previewExpiryTracker.clear()
        previousEntries.forEach { retractClearedInterventions(it, null) }
        checkJob?.cancel()
        checkJob = null
        refreshJob?.cancel()
        refreshJob = null
        slowCheck = false
        resetBackoff()
        publish()
    }

    fun setNetworkAvailable(available: Boolean) {
        networkAvailable = available
        if (!available) {
            refreshJob?.cancel()
            refreshJob = null
            watching.replaceAll { _, work -> work.copy(state = "unknown", start = false) }
        }
        sync()
    }

    fun setBackground(value: Boolean) {
        background = value
        if (!value) {
            resetBackoff()
            lastScreenInteractive = isScreenInteractive()
        }
        sync()
    }

    fun update(work: RemoteWork, fromSnapshot: Boolean = false) {
        if (work.reset) {
            val previousEntries = watching.values.toList()
            watching.clear()
            previewExpiryTracker.clear()
            previousEntries.forEach { retractClearedInterventions(it, null) }
        } else {
            if (work.runnerId.isBlank() || work.hubSessionId.isBlank()) return
            val previous = watching[work.key]
            val sameTurn = previous != null && previous.matchesTurn(work.turnId) &&
                !(work.desktopSessionId.isNotBlank() && previous.turnId.isNotBlank())
            if (work.start && work.active && work.startedAtMs > 0 && !sameTurn) {
                val initial = work.copy(questionId = if (work.state == "waiting_input") work.questionId.trim() else "")
                watching.remove(work.key)
                if (previous != null) retractClearedInterventions(previous, initial)
                watching[work.key] = initial
                notifyApprovalIfNeeded(initial)
                notifyQuestionIfNeeded(initial)
            } else {
                if (previous == null || !sameTurn) return
                if (work.completed || work.failed || work.stopped) {
                    watching.remove(work.key)
                    retractClearedInterventions(previous, null)
                    if (previous.notifyOnFinish && !work.stopped) onFinish(previous.copy(state = work.state))
                } else {
                    val nextState = if (!fromSnapshot && background && work.running && !previous.active) previous.state else work.state
                    val next = work.copy(
                        turnId = work.turnId.ifBlank { previous.turnId },
                        startedAtMs = previous.startedAtMs,
                        pausedMs = maxOf(previous.pausedMs, work.pausedMs),
                        title = work.title.takeUnless { it.isBlank() || it == work.hubSessionId } ?: previous.title,
                        deviceName = work.deviceName.ifBlank { previous.deviceName },
                        agent = work.agent.ifBlank { previous.agent },
                        state = nextState,
                        questionId = if (nextState == "waiting_input") work.questionId.trim() else "",
                    )
                    retractClearedInterventions(previous, next)
                    watching[work.key] = next
                    notifyApprovalIfNeeded(next)
                    notifyQuestionIfNeeded(next)
                }
            }
        }
        sync()
    }

    fun finishFromPush(key: String, turnId: String, sentAtMs: Long) {
        val cleanKey = key.trim()
        if (cleanKey.isEmpty()) return
        val matching = watching.values.filter { it.matchesSessionKey(cleanKey) && it.matchesPushTurn(turnId) }
        if (matching.size > 1) {
            refreshAuthoritativeState()
            return
        }
        val work = matching.singleOrNull() ?: return
        val skewToleranceMs = if (turnId.isNotBlank() && work.effectiveApprovalTurnId == turnId) {
            AgentHubFcmPayloadHandler.COMPLETION_CLOCK_SKEW_MS
        } else 0L
        if (sentAtMs > 0 && sentAtMs < work.startedAtMs - skewToleranceMs) return
        watching.remove(work.key)
        retractClearedInterventions(work, null)
        sync()
    }

    fun cancelApprovalFromPush(approvalId: String, sessionKey: String? = null, turnId: String = "") {
        val cleanId = approvalId.trim()
        if (cleanId.isEmpty()) return
        val cleanSession = sessionKey?.trim().orEmpty()
        val cleanTurn = turnId.trim()
        val matching = watching.entries.toList().filter { (_, work) ->
            (cleanSession.isEmpty() || work.matchesSessionKey(cleanSession)) &&
                work.matchesPushTurn(cleanTurn) &&
                work.approval?.id?.trim() == cleanId
        }
        if (matching.isEmpty()) return
        if (matching.size > 1) {
            refreshAuthoritativeState()
            return
        }
        var changed = false
        for ((key, work) in matching) {
            val updated = work.copy(
                approval = null,
                state = if (work.state == "waiting") "running" else work.state,
            )
            watching[key] = updated
            retractClearedInterventions(work, updated)
            changed = true
        }
        if (changed) syncAfterInterventionCleared()
    }

    fun cancelQuestionFromPush(questionId: String, sessionKey: String?, turnId: String = "") {
        val cleanId = questionId.trim()
        val cleanSession = sessionKey?.trim().orEmpty()
        if (cleanId.isEmpty() && cleanSession.isEmpty()) return
        val cleanTurn = turnId.trim()
        val eligible = watching.entries.toList().filter { (_, work) ->
            (cleanSession.isEmpty() || work.matchesSessionKey(cleanSession)) &&
                work.matchesTurn(cleanTurn) &&
                work.state == "waiting_input" &&
                work.approval == null
        }
        if (eligible.isEmpty()) return
        if (cleanSession.isEmpty() || isRunnerlessAgentHubSessionKey(cleanSession)) {
            val exactMatches = if (cleanId.isNotEmpty()) {
                eligible.filter { (_, work) -> work.questionId.trim() == cleanId }
            } else {
                emptyList()
            }
            val hasBlankQuestionId = eligible.any { (_, work) -> work.questionId.trim().isEmpty() }
            if (exactMatches.size == 1 && !hasBlankQuestionId) {
                val (key, work) = exactMatches.single()
                val updated = work.copy(state = "running", questionId = "")
                watching[key] = updated
                retractClearedInterventions(work, updated)
                syncAfterInterventionCleared()
            } else if (cleanId.isEmpty() || exactMatches.size > 1 || hasBlankQuestionId) {
                refreshAuthoritativeState()
            }
            return
        }
        var changed = false
        var needsRefresh = false
        for ((key, work) in eligible) {
            val currentQuestionId = work.questionId.trim()
            if (cleanId.isNotEmpty() && currentQuestionId.isNotEmpty()) {
                if (currentQuestionId == cleanId) {
                    val updated = work.copy(state = "running", questionId = "")
                    watching[key] = updated
                    retractClearedInterventions(work, updated)
                    changed = true
                }
            } else {
                needsRefresh = true
            }
        }
        if (changed) {
            syncAfterInterventionCleared()
        } else if (needsRefresh) {
            refreshAuthoritativeState()
        }
    }

    private fun syncAfterInterventionCleared() {
        if (background && client != null && networkAvailable) {
            refreshAuthoritativeState()
        } else {
            sync()
            refreshAuthoritativeState()
        }
    }

    private fun refreshAuthoritativeState() {
        val gateway = client ?: return
        if (!networkAvailable || watching.isEmpty()) return
        resetBackoff()
        if (background) {
            checkJob?.cancel()
            checkJob = null
            sync()
            return
        }
        if (refreshJob?.isActive == true) return
        refreshJob = monitorScope.launch {
            val requested = watching.toMap()
            val pollResult = withContext(ioDispatcher) {
                pollGateway(gateway, requested)
            }
            if (pollResult.status == 401 || pollResult.status == 403) {
                watching.replaceAll { _, work -> work.copy(state = "auth", start = false) }
                publish()
                return@launch
            }
            if (pollResult.status == 429) return@launch
            applyPollUpdates(requested, pollResult.updates)
        }
    }

    fun visibleWork() = watching.values.filterNot { it.overlayId in dismissed }.map { work ->
        when {
            !networkAvailable -> work.copy(state = "network_lost")
            slowCheck && work.active -> work.copy(state = "syncing")
            else -> work
        }
    }

    fun publish() {
        val visible = visibleWork()
        onChange(visible.firstOrNull { it.waiting && it.approval != null }
            ?: visible.lastOrNull { it.active && it.notifyOnFinish } ?: visible.lastOrNull { it.active } ?: visible.lastOrNull())
    }

    internal fun applyPollUpdates(requested: Map<String, RemoteWork>, updates: List<RemoteWork>) {
        val updatedKeys = hashSetOf<String>()
        for (work in updates) {
            val latest = watching[work.key] ?: continue
            if (latest.overlayId != work.overlayId || !latest.matchesTurn(work.turnId)) continue
            if (shouldSkipInFlightPollUpdate(requested[work.key], latest, work)) continue
            val next = if (latest === requested[work.key]) work else latest.copy(
                turnId = latest.turnId.ifBlank { work.turnId },
                state = work.state,
                approval = work.approval,
                questionId = work.questionId,
            )
            updatedKeys.add(work.key)
            update(next, fromSnapshot = true)
        }
        for (work in watching.values.toList()) {
            if (work.key !in updatedKeys) {
                notifyApprovalIfNeeded(work)
                notifyQuestionIfNeeded(work)
            }
        }
    }

    private fun approvalNotificationKey(work: RemoteWork, approvalId: String): String =
        "${work.key}:${work.effectiveApprovalTurnId}:${approvalId.trim()}"

    private fun notifyApprovalIfNeeded(work: RemoteWork) {
        if (!work.waiting) return
        val approval = work.approval ?: return
        val approvalId = approval.id.trim()
        if (approvalId.isEmpty()) return
        val dedupKey = approvalNotificationKey(work, approvalId)
        if (dedupKey in notifiedApprovalIds) return
        if (onApproval(work, approval)) {
            notifiedApprovalIds.add(dedupKey)
        }
    }

    private fun questionNotificationKey(work: RemoteWork, questionId: String): String =
        "${work.key}:${work.turnId.trim()}:${questionId.trim()}"

    private fun notifyQuestionIfNeeded(work: RemoteWork) {
        if (work.state != "waiting_input" || work.approval != null) return
        val questionId = work.questionId.trim()
        if (questionId.isEmpty()) return
        val dedupKey = questionNotificationKey(work, questionId)
        if (dedupKey in notifiedQuestionIds) return
        if (onQuestion(work, questionId)) {
            notifiedQuestionIds.add(dedupKey)
        }
    }

    private fun retractClearedInterventions(previous: RemoteWork, next: RemoteWork?) {
        val prevApprovalId = previous.approval?.id?.trim().orEmpty()
        val nextApprovalId = if (next?.waiting == true) next.approval?.id?.trim().orEmpty() else ""
        val prevApprovalTurnId = previous.effectiveApprovalTurnId
        val nextApprovalTurnId = next?.effectiveApprovalTurnId.orEmpty()
        val sameApproval = prevApprovalId == nextApprovalId &&
            (next == null || prevApprovalTurnId == nextApprovalTurnId)
        if (previous.waiting && prevApprovalId.isNotEmpty() && !sameApproval) {
            val scopedId = AgentHubFcmPayloadHandler.approvalNotificationId(prevApprovalId, previous.key, prevApprovalTurnId)
            onRetractNotification(scopedId)
            if (prevApprovalTurnId.isNotEmpty()) {
                val sessionOnlyId = AgentHubFcmPayloadHandler.approvalNotificationId(prevApprovalId, previous.key)
                if (sessionOnlyId != scopedId && AgentHubFcmPayloadHandler.isActiveInterventionNotification(sessionOnlyId)) {
                    onRetractNotification(sessionOnlyId)
                }
            }
            val legacyId = AgentHubFcmPayloadHandler.approvalNotificationId(prevApprovalId)
            val otherHasSameApproval = watching.values.any { other ->
                other.key != previous.key &&
                    other.waiting &&
                    other.approval?.id?.trim() == prevApprovalId
            }
            if (legacyId != scopedId && !otherHasSameApproval && AgentHubFcmPayloadHandler.isActiveInterventionNotification(legacyId)) {
                onRetractNotification(legacyId)
            }
        }
        val prevQuestionId = previous.questionId.trim()
        val nextQuestionId = if (next?.state == "waiting_input" && next.approval == null) next.questionId.trim() else ""
        val sameQuestion = prevQuestionId == nextQuestionId &&
            (next == null || previous.turnId.trim() == next.turnId.trim())
        if (previous.state == "waiting_input" && previous.approval == null && prevQuestionId.isNotEmpty() && !sameQuestion) {
            val scopedId = AgentHubFcmPayloadHandler.questionNotificationId(prevQuestionId, previous.key, previous.turnId)
            onRetractNotification(scopedId)
            if (previous.turnId.isNotBlank()) {
                val sessionOnlyId = AgentHubFcmPayloadHandler.questionNotificationId(prevQuestionId, previous.key)
                if (sessionOnlyId != scopedId && AgentHubFcmPayloadHandler.isActiveInterventionNotification(sessionOnlyId)) {
                    onRetractNotification(sessionOnlyId)
                }
            }
            val legacyId = AgentHubFcmPayloadHandler.questionNotificationId(prevQuestionId)
            val otherHasSameQuestion = watching.values.any { other ->
                other.key != previous.key &&
                    other.state == "waiting_input" &&
                    other.approval == null &&
                    other.questionId.trim() == prevQuestionId
            }
            if (legacyId != scopedId && !otherHasSameQuestion && AgentHubFcmPayloadHandler.isActiveInterventionNotification(legacyId)) {
                onRetractNotification(legacyId)
            }
        }
    }

    private fun sync() {
        val gateway = client
        if (!background || !networkAvailable || watching.isEmpty() || gateway == null) {
            checkJob?.cancel()
            checkJob = null
            slowCheck = false
            resetBackoff()
            publish()
            return
        }
        publish()
        if (checkJob?.isActive == true) return
        checkJob = monitorScope.launch {
            resetBackoff()
            lastScreenInteractive = isScreenInteractive()
            while (isActive && watching.isNotEmpty()) {
                val requested = watching.toMap()
                val watchdog = launch {
                    delay(STATUS_CHECK_MS)
                    slowCheck = true
                    publish()
                }
                val pollResult = try {
                    withContext(ioDispatcher) {
                        pollGateway(gateway, requested)
                    }
                } finally {
                    watchdog.cancel()
                }
                val slow = slowCheck
                slowCheck = false
                if (pollResult.status == 401 || pollResult.status == 403) {
                    watching.replaceAll { _, work -> work.copy(state = "auth", start = false) }
                    publish()
                    break
                }
                if (pollResult.status != 429) {
                    applyPollUpdates(requested, pollResult.updates)
                }
                if (watching.isEmpty()) break
                if (slow) publish()
                val fallbackDelayMs = advancePollInterval()
                delay(resolvePollDelayMs(pollResult.status, pollResult.retryAfter, fallbackDelayMs))
            }
        }
    }

    companion object {
        internal const val STATUS_CHECK_MS = 5_000L
        internal const val BACKOFF_INITIAL_MS = 15_000L
        internal const val OVERLAY_VISIBLE_MAX_MS = 15_000L
        internal const val MAX_RETRY_MS = 60_000L
        internal const val SCREEN_OFF_MAX_MS = 120_000L

        internal fun defaultScope(
            dispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
            onUnhandledError: (Throwable) -> Unit = { error ->
                runCatching { android.util.Log.w("RemoteWorkMonitor", "Polling coroutine failed", error) }
            },
        ): CoroutineScope = CoroutineScope(
            SupervisorJob() + dispatcher + CoroutineExceptionHandler { _, throwable ->
                onUnhandledError(throwable)
            },
        )

        internal fun defaultPollGateway(
            gateway: AgentHubGatewayClient,
            requested: Map<String, RemoteWork>,
            previewExpiryTracker: DesktopPreviewExpiryTracker = DesktopPreviewExpiryTracker(),
        ): GatewayPollResult {
            val response = gateway.proxyJson("GET", "/v3/remote/sessions", null, STATUS_CHECK_MS.toInt())
            if (response.status == 429) {
                return GatewayPollResult(
                    status = response.status,
                    updates = emptyList(),
                    retryAfter = response.retryAfter,
                )
            }
            val updates = reconcile(requested, if (response.ok) response.bodyJson else null, previewExpiryTracker) { runner ->
                val path = "/v3/remote/runners/${MobileNodeRelayWorker.encodeSegment(runner)}/hello"
                gateway.proxyJson("GET", path, null, STATUS_CHECK_MS.toInt()).takeIf { it.ok }?.bodyJson
            }
            return GatewayPollResult(
                status = response.status,
                updates = updates,
                retryAfter = response.retryAfter,
            )
        }

        internal fun resolvePollDelayMs(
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

        internal fun nextPollIntervalMs(
            currentIntervalMs: Long,
            hasActiveWork: Boolean,
            screenInteractive: Boolean,
            fcmActive: Boolean,
            persistentKeepAlive: Boolean,
            overlayVisible: Boolean = false,
        ): Long {
            val maxCap = if (!screenInteractive) SCREEN_OFF_MAX_MS else MAX_RETRY_MS
            if (!hasActiveWork) {
                val base = currentIntervalMs.coerceAtLeast(STATUS_CHECK_MS)
                return (base * 2).coerceAtMost(maxCap)
            }
            val shouldBackoff = !screenInteractive || (fcmActive && !persistentKeepAlive)
            if (!shouldBackoff) return STATUS_CHECK_MS
            val activeCap = if (screenInteractive && overlayVisible) OVERLAY_VISIBLE_MAX_MS else maxCap
            return if (currentIntervalMs < BACKOFF_INITIAL_MS) {
                BACKOFF_INITIAL_MS.coerceAtMost(activeCap)
            } else {
                (currentIntervalMs * 2).coerceAtMost(activeCap)
            }
        }

        internal fun shouldSkipInFlightPollUpdate(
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

        private fun JsonObject.text(name: String) = (get(name) as? JsonPrimitive)?.contentOrNull.orEmpty().trim()
        private fun JsonObject.flag(name: String) = (get(name) as? JsonPrimitive)?.booleanOrNull

        private fun parseObject(payload: String?) = payload?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }

        private fun executionState(raw: String) = when (val state = raw.lowercase()) {
            "running", "active", "streaming", "executing", "thinking", "working", "busy", "in_progress" -> "running"
            "awaiting_permission", "waiting_approval" -> "waiting"
            "awaiting_input", "waiting_input" -> "waiting_input"
            "" -> "unknown"
            else -> state
        }

        private fun desktopState(
            runnerId: String,
            hello: JsonObject,
            id: String,
            controlled: Boolean,
            previewExpiryTracker: DesktopPreviewExpiryTracker,
        ): String {
            val discovery = hello["discovery"] as? JsonObject ?: return "unknown"
            val sessions = discovery["candidates"] as? JsonArray ?: return "unknown"
            val candidate = sessions.filterIsInstance<JsonObject>().firstOrNull {
                it.text("provider_session_id").equals(id, ignoreCase = true)
            } ?: return "unknown"
            val state = executionState(candidate.text("execution_state"))
            if (controlled && state != "idle") return state
            val active = candidate.flag("desktop_active")
            if (state != "idle" && state != "unknown" && state != "running") return state
            if (active == false) return "idle"
            val lastActivity = candidate.text("last_activity_at_ms").toLongOrNull() ?: 0L
            val expired = !controlled && candidate.text("provider") == "codex" && lastActivity > 0L &&
                (active == true || state == "running") &&
                previewExpiryTracker.isExpired(
                    runnerId = runnerId,
                    providerSessionId = candidate.text("provider_session_id"),
                    activityAtMs = lastActivity,
                    runnerLatestActivityMs = computeRunnerLatestActivityMs(hello),
                )
            return when {
                expired -> "unknown"
                active == true -> "running"
                controlled -> "unknown"
                else -> state
            }
        }

        internal fun reconcile(
            requested: Map<String, RemoteWork>,
            payload: String?,
            previewExpiryTracker: DesktopPreviewExpiryTracker = DesktopPreviewExpiryTracker(),
            fetchHello: (String) -> String? = { null },
        ): List<RemoteWork> {
            val snapshot = parseObject(payload)?.takeIf { it.flag("ok") != false }
            val sessions = snapshot?.get("sessions") as? JsonArray
            val complete = sessions != null && snapshot.flag("has_more") != true
            val runners = (snapshot?.get("runners") as? JsonArray).orEmpty()
                .filterIsInstance<JsonObject>().associateBy { it.text("runner_id").ifBlank { it.text("id") } }
            val previews = mutableMapOf<String, JsonObject>()
            val fetchedHellos = mutableMapOf<String, JsonObject>()
            val changes = mutableMapOf<String, RemoteWork>()
            for (item in sessions.orEmpty()) {
                val session = item as? JsonObject ?: continue
                val binding = session["binding"] as? JsonObject ?: session
                val key = "ah:${session.text("runner_id")}::${binding.text("hub_session_id")}"
                val work = requested[key] ?: continue
                val turn = binding.text("current_turn_id")
                val runner = runners[work.runnerId]
                val raw = executionState(binding.text("execution_state").ifBlank { session.text("execution_state") })
                val preview = turn.isBlank() && binding.flag("control_connected") != true
                val checkControlledTurn = raw == "running" && binding["current_turn_id"] == JsonNull &&
                    binding.flag("control_connected") == true && session.text("provider") == "codex"
                val nativeId = when {
                    checkControlledTurn -> binding.text("provider_session_id")
                    preview -> work.desktopSessionId
                    else -> ""
                }
                val state = when {
                    session.flag("online") == false || runner?.flag("online") == false -> "workstation_offline"
                    !work.matchesTurn(turn) || raw == "releasing_control" -> "stopped"
                    nativeId.isNotBlank() && (raw == "idle" || raw == "unknown" || raw == "running") -> {
                        val hello = previews.getOrPut(work.runnerId) {
                            (runner?.get("hello") as? JsonObject)?.takeIf { it["discovery"] is JsonObject }
                                ?: fetchedHellos.getOrPut(work.runnerId) {
                                    (parseObject(fetchHello(work.runnerId))?.get("hello") as? JsonObject) ?: JsonObject(emptyMap())
                                }
                        }
                        desktopState(work.runnerId, hello, nativeId, checkControlledTurn, previewExpiryTracker)
                    }
                    work.desktopSessionId.isBlank() &&
                        binding.flag("control_connected") == false &&
                        turn.isBlank() &&
                        raw == "unknown" &&
                        session.flag("desktop_active") != true -> "stopped"
                    preview && raw == "unknown" && session.flag("desktop_active") != null ->
                        if (session.flag("desktop_active") == true) "running" else "idle"
                    else -> raw
                }
                val activity = session.text("last_activity_at_ms").toLongOrNull()
                    ?: binding.text("last_activity_at_ms").toLongOrNull() ?: work.activityAtMs
                val stale = (work.activityAtMs > 0L && activity > work.activityAtMs) || work.waiting
                val approval = if (state == "waiting") {
                    val hello = (runner?.get("hello") as? JsonObject)?.takeIf { it["pending_approvals"] is JsonArray }
                        ?: previews[work.runnerId]?.takeIf { it["pending_approvals"] is JsonArray }
                        ?: fetchedHellos.getOrPut(work.runnerId) {
                            (parseObject(fetchHello(work.runnerId))?.get("hello") as? JsonObject) ?: JsonObject(emptyMap())
                        }
                    val generation = binding.text("host_generation").ifBlank { hello.text("host_generation") }
                    val effectiveTurn = turn.ifBlank { work.turnId }
                    WorkApproval.remote(hello, work.hubSessionId, effectiveTurn, generation)
                } else null
                val question = if (state == "waiting_input") {
                    val hello = (runner?.get("hello") as? JsonObject)?.takeIf { it["pending_questions"] is JsonArray }
                        ?: previews[work.runnerId]?.takeIf { it["pending_questions"] is JsonArray }
                        ?: fetchedHellos.getOrPut(work.runnerId) {
                            (parseObject(fetchHello(work.runnerId))?.get("hello") as? JsonObject) ?: JsonObject(emptyMap())
                        }
                    val generation = binding.text("host_generation").ifBlank { hello.text("host_generation") }
                    val effectiveTurn = turn.ifBlank { work.turnId }
                    RemoteQuestionIdentity.resolve(hello, work.hubSessionId, effectiveTurn, generation)
                } else null
                changes[key] = work.copy(
                    state = state,
                    turnId = work.turnId.ifBlank { turn }.ifBlank { approval?.turnId.orEmpty() }.ifBlank { question?.turnId.orEmpty() },
                    start = false,
                    approval = approval,
                    questionId = question?.questionId.orEmpty(),
                    activityAtMs = activity,
                    step = if (stale) "" else work.step,
                    steps = if (stale) work.steps.map { if (it.status == "running") it.copy(status = "previous") else it } else work.steps,
                )
            }
            return requested.mapNotNull { (key, work) ->
                val next = changes[key] ?: work.copy(state = if (complete) "stopped" else "offline", start = false)
                next.takeIf { it.state != work.state || it.turnId != work.turnId || it.activityAtMs != work.activityAtMs ||
                    it.approval != work.approval || it.questionId != work.questionId }
            }
        }
    }
}
