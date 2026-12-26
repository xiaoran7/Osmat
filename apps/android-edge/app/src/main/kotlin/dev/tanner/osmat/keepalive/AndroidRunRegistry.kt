package dev.tanner.osmat.keepalive

import dev.tanner.osmat.privilege.ProcessTreeReaper
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant
import java.util.UUID
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Detached background run registry, replayable event buffer (1024 frames/run), live steer queue,
 * millisecond abort coordinator, and interactive HITL approval waiter for Osmat Android Edge.
 *
 * Author: Tanner
 */
class AndroidRunRegistry(
    private val streamHub: GatewayStreamHub? = null,
    private val onApprovalDismissed: ((String) -> Unit)? = null,
    private val onRunStarted: ((runId: String, sessionId: String) -> Unit)? = null,
    private val onRunEvent: ((runId: String, event: String, dataJson: String) -> Unit)? = null,
    private val onRunFinished: ((runId: String) -> Unit)? = null,
) : AutoCloseable {

    enum class SteerBoundary { NEXT_TURN, LAST_TURN, FINISH_IF_EMPTY }
    enum class SteerStatus { QUEUED, INACTIVE, CLOSED, FULL }

    data class BufferedRunEvent(
        val seq: Long,
        val event: String,
        val dataJson: String,
        val timestampMs: Long = System.currentTimeMillis(),
    )

    data class ApprovalDecision(
        val approved: Boolean,
        val allowInSession: Boolean = false,
        val reason: String? = null,
    )

    data class PendingApproval(
        val approvalId: String,
        val runId: String,
        val sessionId: String,
        val turn: Int,
        val toolCallId: String,
        val toolName: String,
        val input: JsonObject,
        val code: String,
        val reason: String,
        val risk: String,
        val createdAtIso: String,
        val deferred: CompletableDeferred<ApprovalDecision>,
    ) {
        fun toPublicJson(): JsonObject = buildJsonObject {
            put("approvalId", approvalId)
            put("toolCallId", toolCallId)
            put("toolName", toolName)
            put("input", input)
            put("code", code)
            put("reason", reason)
            put("risk", risk)
            put("createdAt", createdAtIso)
        }
    }

    data class ResolveApprovalResult(
        val found: Boolean,
        val conflict: String? = null,
        val message: String? = null,
        val runId: String? = null,
        val sessionId: String? = null,
        val approvalId: String? = null,
        val toolCallId: String? = null,
        val toolName: String? = null,
    )

    data class SubscriptionResult(
        val found: Boolean,
        val finished: Boolean,
        val replay: List<BufferedRunEvent>,
        val unsubscribe: () -> Unit,
        val replayGap: Boolean = false,
        val oldestRetainedSeq: Long? = null,
        val latestSeq: Long = 0L,
    )

    internal class RunSubscriber(
        val onEvent: (BufferedRunEvent) -> Unit,
        val onClose: (() -> Unit)? = null,
    )

    internal class ActiveRunEntry(
        val runId: String,
        val sessionId: String,
        val startedAtIso: String,
        var acceptsSteer: Boolean,
    ) {
        @Volatile var status: String = STATUS_RUNNING
        @Volatile var finished: Boolean = false
        @Volatile var finishedAtMs: Long = 0L
        @Volatile var terminalEmitted: Boolean = false
        @Volatile var job: Job? = null
        @Volatile var abortConnectionHook: (() -> Unit)? = null
        @Volatile var activeProcess: Process? = null
        @Volatile var pendingApproval: PendingApproval? = null
        @Volatile var sessionEpoch: Long? = null
        val cancelled = AtomicBoolean(false)
        val events = ArrayDeque<BufferedRunEvent>(64)
        var lastSeq: Long = 0L
        val steerQueue = ArrayDeque<PhoneDirectWireClient.AgentMessage.User>(4)
        val subscribers = CopyOnWriteArraySet<RunSubscriber>()
    }

    inner class RunHandle internal constructor(private val entry: ActiveRunEntry) {
        val runId: String get() = entry.runId
        val sessionId: String get() = entry.sessionId
        val sessionEpoch: Long? get() = entry.sessionEpoch

        fun isCancelled(): Boolean = entry.cancelled.get()

        fun publishEvent(event: String, dataJson: String): Long =
            this@AndroidRunRegistry.publishEventInternal(entry, event, dataJson)

        fun setAbortConnectionHook(hook: (() -> Unit)?) {
            entry.abortConnectionHook = hook
            if (hook != null && entry.cancelled.get()) {
                runCatching { hook.invoke() }
            }
        }

        fun setActiveProcess(proc: Process?) {
            entry.activeProcess = proc
            if (proc != null && entry.cancelled.get() && proc.isAlive) {
                ProcessTreeReaper.submitTermination {
                    if (proc.isAlive) ProcessTreeReaper.terminateProcessTree(proc)
                }
            }
        }

        fun drainSteer(boundary: SteerBoundary): List<PhoneDirectWireClient.AgentMessage.User> = synchronized(lock) {
            // The HTTP handler can enqueue concurrently, including while the final reply is persisted.
            if (boundary == SteerBoundary.LAST_TURN ||
                (boundary == SteerBoundary.FINISH_IF_EMPTY && entry.steerQueue.isEmpty())
            ) entry.acceptsSteer = false
            entry.steerQueue.toList().also { entry.steerQueue.clear() }
        }

        suspend fun awaitApproval(
            turn: Int,
            toolCallId: String,
            toolName: String,
            input: JsonObject,
            code: String,
            reason: String,
            risk: String,
            onInlineNotify: ((approvalId: String, summary: String) -> Unit)? = null,
        ): ApprovalDecision {
            if (entry.cancelled.get()) {
                return ApprovalDecision(approved = false, reason = "Run aborted while waiting for approval.")
            }
            val approvalId = "appr_${UUID.randomUUID().toString().replace("-", "").take(12)}"
            val deferred = CompletableDeferred<ApprovalDecision>()
            val pending = PendingApproval(
                approvalId = approvalId,
                runId = entry.runId,
                sessionId = entry.sessionId,
                turn = turn,
                toolCallId = toolCallId,
                toolName = toolName,
                input = input,
                code = code,
                reason = reason,
                risk = risk,
                createdAtIso = Instant.now().toString(),
                deferred = deferred,
            )
            synchronized(lock) {
                if (entry.cancelled.get() || entry.finished) {
                    return ApprovalDecision(approved = false, reason = "Run aborted while waiting for approval.")
                }
                entry.pendingApproval = pending
                entry.status = STATUS_AWAITING_APPROVAL
            }

            publishEvent(
                "approval_needed",
                buildJsonObject {
                    put("type", "approval_needed")
                    put("runId", entry.runId)
                    put("sessionId", entry.sessionId)
                    put("turn", turn)
                    put("approvalId", approvalId)
                    put("toolCallId", toolCallId)
                    put("toolName", toolName)
                    put("input", input)
                    put("code", code)
                    put("reason", reason)
                    put("risk", risk)
                }.toString(),
            )
            val shouldNotify = synchronized(lock) {
                !entry.cancelled.get() && !entry.finished && entry.pendingApproval === pending && !deferred.isCompleted
            }
            var inlineNotified = false
            if (shouldNotify && onInlineNotify != null) {
                inlineNotified = true
                runCatching { onInlineNotify.invoke(approvalId, "$toolName: $reason".take(180)) }
                val stillPending = synchronized(lock) {
                    !entry.cancelled.get() && !entry.finished && entry.pendingApproval === pending && !deferred.isCompleted
                }
                if (!stillPending) {
                    dismissApprovalNotification(approvalId)
                }
            }

            val decision = try {
                deferred.await()
            } catch (e: CancellationException) {
                clearPendingApproval(entry, approvalId)
                throw e
            } finally {
                if (inlineNotified) {
                    dismissApprovalNotification(approvalId)
                }
            }

            val resolvedEventJson = buildJsonObject {
                put("type", "approval_resolved")
                put("runId", entry.runId)
                put("sessionId", entry.sessionId)
                put("turn", turn)
                put("approvalId", approvalId)
                put("toolCallId", toolCallId)
                put("toolName", toolName)
                put("approved", decision.approved)
            }.toString()
            publishEvent("approval_resolved", resolvedEventJson)
            return decision
        }
    }

    private val lock = Any()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val activeRuns = LinkedHashMap<String, ActiveRunEntry>()
    private val activeRunsBySession = HashMap<String, ActiveRunEntry>()
    private val recentFinished = LinkedHashMap<String, ActiveRunEntry>()

    fun startDetachedRun(
        runId: String,
        sessionId: String,
        onWakeAcquire: (() -> Unit)? = null,
        onWakeRelease: (() -> Unit)? = null,
        resolveSessionEpoch: ((supersededSameSession: Boolean) -> Long)? = null,
        acceptsSteer: Boolean = true,
        block: suspend (RunHandle) -> Unit,
    ): String {
        val cleanRunId = runId.trim().ifEmpty { "run_${UUID.randomUUID().toString().replace("-", "").take(12)}" }
        val cleanSessionId = sessionId.trim().ifEmpty { "default" }
        val entry = ActiveRunEntry(
            runId = cleanRunId,
            sessionId = cleanSessionId,
            startedAtIso = Instant.now().toString(),
            acceptsSteer = acceptsSteer,
        )
        val superseded = ArrayList<ActiveRunEntry>(2)
        synchronized(lock) {
            pruneRecentFinishedLocked()
            activeRunsBySession[cleanSessionId]?.let { prior ->
                activeRuns.remove(prior.runId)
                superseded.add(prior)
            }
            activeRuns[cleanRunId]?.let { priorSame ->
                if (priorSame !in superseded) {
                    if (activeRunsBySession[priorSame.sessionId] === priorSame) {
                        activeRunsBySession.remove(priorSame.sessionId)
                    }
                    superseded.add(priorSame)
                }
            }
            recentFinished.remove(cleanRunId)
            activeRuns[cleanRunId] = entry
            activeRunsBySession[cleanSessionId] = entry
            val supersededSameSession = superseded.any { it.sessionId == cleanSessionId }
            entry.sessionEpoch = resolveSessionEpoch?.invoke(supersededSameSession)
        }
        val priorJobs = superseded.mapNotNull { it.job }
        for (old in superseded) {
            cancelEntryExecution(old, "Superseded by a new run in this session.")
        }

        runCatching { onRunStarted?.invoke(cleanRunId, cleanSessionId) }

        val handle = RunHandle(entry)
        val job = scope.launch(start = CoroutineStart.LAZY) {
            onWakeAcquire?.invoke()
            try {
                for (pj in priorJobs) {
                    if (entry.cancelled.get()) throw CancellationException("Run aborted.")
                    runCatching { withTimeoutOrNull(1_500L) { pj.join() } }
                }
                if (entry.cancelled.get()) throw CancellationException("Run aborted.")
                block(handle)
            } catch (e: CancellationException) {
                if (!entry.terminalEmitted) {
                    val msg = e.message?.takeIf { it.isNotBlank() } ?: "Run aborted."
                    publishEventInternal(
                        entry,
                        "run_error",
                        buildJsonObject {
                            put("type", "run_error")
                            put("ok", false)
                            put("runId", entry.runId)
                            put("sessionId", entry.sessionId)
                            put("turn", 0)
                            put("code", "RUN_ABORTED")
                            put("message", msg)
                            put("error", msg)
                        }.toString(),
                    )
                }
            } catch (t: Throwable) {
                if (!entry.terminalEmitted) {
                    val msg = t.message?.takeIf { it.isNotBlank() } ?: t::class.java.simpleName
                    publishEventInternal(
                        entry,
                        "run_error",
                        buildJsonObject {
                            put("type", "run_error")
                            put("ok", false)
                            put("runId", entry.runId)
                            put("sessionId", entry.sessionId)
                            put("turn", 0)
                            put("code", "RUN_INTERNAL_ERROR")
                            put("message", msg)
                            put("error", msg)
                        }.toString(),
                    )
                }
            } finally {
                onWakeRelease?.invoke()
            }
        }
        entry.job = job
        job.invokeOnCompletion { finishRun(entry) }
        job.start()
        return cleanRunId
    }

    fun subscribe(
        runId: String,
        afterSeq: Long,
        onClose: (() -> Unit)? = null,
        listener: (BufferedRunEvent) -> Unit,
    ): SubscriptionResult {
        val key = runId.trim()
        val normalizedAfter = afterSeq.coerceAtLeast(0L)
        synchronized(lock) {
            pruneRecentFinishedLocked()
            val entry = activeRuns[key] ?: recentFinished[key]
                ?: return SubscriptionResult(found = false, finished = true, replay = emptyList(), unsubscribe = {})
            val isFinished = entry.finished || !activeRuns.containsKey(key)
            val oldestRetainedSeq = entry.events.firstOrNull()?.seq
            val latestSeq = entry.lastSeq
            if (oldestRetainedSeq != null && oldestRetainedSeq > normalizedAfter + 1L) {
                return SubscriptionResult(
                    found = true,
                    finished = isFinished,
                    replay = emptyList(),
                    unsubscribe = {},
                    replayGap = true,
                    oldestRetainedSeq = oldestRetainedSeq,
                    latestSeq = latestSeq,
                )
            }
            val replay = entry.events.filter { it.seq > normalizedAfter }
            val subscriber = RunSubscriber(onEvent = listener, onClose = onClose)
            if (!isFinished) {
                entry.subscribers.add(subscriber)
            }
            return SubscriptionResult(
                found = true,
                finished = isFinished,
                replay = replay,
                unsubscribe = { entry.subscribers.remove(subscriber) },
                replayGap = false,
                oldestRetainedSeq = oldestRetainedSeq,
                latestSeq = latestSeq,
            )
        }
    }

    fun listActiveRuns(sessionId: String? = null): JsonArray {
        val cleanSid = sessionId?.trim()?.takeIf { it.isNotEmpty() }
        synchronized(lock) {
            return buildJsonArray {
                for (entry in activeRuns.values) {
                    if (cleanSid != null && entry.sessionId != cleanSid) continue
                    val pending = entry.pendingApproval
                    add(
                        buildJsonObject {
                            put("runId", entry.runId)
                            put("sessionId", entry.sessionId)
                            put("status", entry.status)
                            put("startedAt", entry.startedAtIso)
                            put("finished", entry.finished)
                            put("lastSeq", entry.lastSeq)
                            if (pending != null) put("pendingApproval", pending.toPublicJson()) else put("pendingApproval", JsonNull)
                        },
                    )
                }
            }
        }
    }

    fun enqueueSteer(runIdOrSessionId: String, message: PhoneDirectWireClient.AgentMessage.User): Pair<SteerStatus, Int> {
        synchronized(lock) {
            val entry = findActiveEntryLocked(runIdOrSessionId) ?: return SteerStatus.INACTIVE to 0
            if (entry.cancelled.get() || entry.terminalEmitted) return SteerStatus.INACTIVE to 0
            if (!entry.acceptsSteer) return SteerStatus.CLOSED to 0
            val bytes = (entry.steerQueue + message).sumOf { item -> item.images.sumOf { it.dataBase64.length } }
            if (entry.steerQueue.size >= MAX_STEER_QUEUE || bytes > LoopbackHttpCodec.MAX_RUN_STREAM_BODY_BYTES) {
                return SteerStatus.FULL to entry.steerQueue.size
            }
            entry.steerQueue.addLast(message)
            return SteerStatus.QUEUED to entry.steerQueue.size
        }
    }

    fun abortRun(runIdOrSessionId: String): Pair<Boolean, String?> {
        val target = synchronized(lock) { findActiveEntryLocked(runIdOrSessionId) } ?: return false to null
        cancelEntryExecution(target, "Run aborted by user.")
        return true to target.sessionId
    }

    fun abortSessionRun(sessionId: String): Boolean {
        val target = synchronized(lock) { activeRunsBySession[sessionId.trim()] } ?: return false
        cancelEntryExecution(target, "Session run aborted.")
        return true
    }

    fun abortSessionRunAndAwait(
        sessionId: String,
        reason: String = "Session run aborted.",
        timeoutMs: Long = 1_500L,
    ): Boolean {
        val target = synchronized(lock) { activeRunsBySession[sessionId.trim()] } ?: return false
        cancelEntryExecution(target, reason)
        val job = target.job
        val boundedTimeout = timeoutMs.coerceAtLeast(0L)
        if (job != null && boundedTimeout > 0L && !job.isCompleted) {
            runCatching {
                runBlocking {
                    withTimeoutOrNull(boundedTimeout) { job.join() }
                }
            }
        }
        return true
    }

    fun resolveApproval(
        approvalIdOrToolCallId: String,
        approved: Boolean,
        allowInSession: Boolean = false,
        reason: String? = null,
        sessionId: String? = null,
        runId: String? = null,
    ): ResolveApprovalResult {
        val target = approvalIdOrToolCallId.trim()
        if (target.isEmpty()) return ResolveApprovalResult(found = false)
        val cleanSessionId = sessionId?.trim()?.takeIf { it.isNotEmpty() }
        val cleanRunId = runId?.trim()?.takeIf { it.isNotEmpty() }
        var matched: PendingApproval? = null
        var conflict: String? = null
        var conflictMessage: String? = null
        synchronized(lock) {
            val exactByApprovalId = activeRuns.values.filter { it.pendingApproval?.approvalId == target }
            val candidates = exactByApprovalId.ifEmpty {
                activeRuns.values.filter { it.pendingApproval?.toolCallId == target }
            }
            if (candidates.isNotEmpty()) {
                val scoped = candidates.filter { entry ->
                    (cleanSessionId == null || entry.sessionId == cleanSessionId) &&
                        (cleanRunId == null || entry.runId == cleanRunId)
                }
                when {
                    scoped.isEmpty() -> {
                        conflict = "scope_mismatch"
                        conflictMessage = "Approval \"$target\" does not match the provided sessionId/runId scope."
                    }
                    scoped.size > 1 -> {
                        conflict = "ambiguous_tool_call_id"
                        conflictMessage = "Multiple active runs share approval target \"$target\"; specify sessionId and runId."
                    }
                    else -> {
                        val entry = scoped[0]
                        matched = entry.pendingApproval
                        entry.pendingApproval = null
                        entry.status = STATUS_RUNNING
                    }
                }
            }
        }
        if (conflict != null) {
            return ResolveApprovalResult(found = false, conflict = conflict, message = conflictMessage)
        }
        val pending = matched ?: return ResolveApprovalResult(found = false)
        dismissApprovalNotification(pending.approvalId)
        pending.deferred.complete(ApprovalDecision(approved = approved, allowInSession = allowInSession, reason = reason))
        return ResolveApprovalResult(
            found = true,
            runId = pending.runId,
            sessionId = pending.sessionId,
            approvalId = pending.approvalId,
            toolCallId = pending.toolCallId,
            toolName = pending.toolName,
        )
    }

    override fun close() {
        val snapshot: List<ActiveRunEntry>
        val subscribersToClose = ArrayList<RunSubscriber>()
        synchronized(lock) {
            snapshot = activeRuns.values.toList()
            for (entry in snapshot) {
                subscribersToClose.addAll(entry.subscribers)
                entry.subscribers.clear()
            }
            activeRuns.clear()
            activeRunsBySession.clear()
            recentFinished.clear()
        }
        for (entry in snapshot) {
            cancelEntryExecution(entry, "Loopback server shutting down.")
        }
        notifySubscribersClosed(subscribersToClose)
        scope.cancel()
    }

    private fun publishEventInternal(entry: ActiveRunEntry, event: String, dataJson: String): Long {
        val frame: BufferedRunEvent
        synchronized(lock) {
            if (entry.finished || entry.terminalEmitted) return entry.lastSeq
            entry.lastSeq += 1L
            frame = BufferedRunEvent(seq = entry.lastSeq, event = event, dataJson = dataJson)
            if (entry.events.size >= MAX_BUFFERED_EVENTS_PER_RUN) {
                entry.events.removeFirst()
            }
            entry.events.addLast(frame)
            if (event == "run_done") {
                entry.status = STATUS_COMPLETED
                entry.terminalEmitted = true
            } else if (event == "run_error") {
                entry.status = STATUS_FAILED
                entry.terminalEmitted = true
            }
        }
        streamHub?.publish(event, dataJson)
        if (synchronized(lock) { activeRuns[entry.runId] === entry }) {
            runCatching { onRunEvent?.invoke(entry.runId, event, dataJson) }
        }
        for (sub in entry.subscribers) {
            runCatching { sub.onEvent(frame) }
        }
        return frame.seq
    }

    private fun cancelEntryExecution(entry: ActiveRunEntry, reason: String) {
        entry.cancelled.set(true)
        val pending = synchronized(lock) {
            val p = entry.pendingApproval
            entry.pendingApproval = null
            p
        }
        if (pending != null) {
            dismissApprovalNotification(pending.approvalId)
            pending.deferred.complete(ApprovalDecision(approved = false, reason = reason))
        }
        runCatching { entry.abortConnectionHook?.invoke() }
        val activeProc = entry.activeProcess
        entry.job?.cancel(CancellationException(reason))
        if (activeProc != null && activeProc.isAlive) {
            ProcessTreeReaper.submitTermination {
                if (activeProc.isAlive) ProcessTreeReaper.terminateProcessTree(activeProc)
            }
        }
    }

    private fun clearPendingApproval(entry: ActiveRunEntry, approvalId: String) {
        val removed = synchronized(lock) {
            val p = entry.pendingApproval
            if (p?.approvalId == approvalId) {
                entry.pendingApproval = null
                if (!entry.finished) entry.status = STATUS_RUNNING
                p
            } else {
                null
            }
        }
        if (removed != null) dismissApprovalNotification(removed.approvalId)
    }

    private fun finishRun(entry: ActiveRunEntry) {
        val pending: PendingApproval?
        val subscribersToClose: List<RunSubscriber>
        synchronized(lock) {
            pending = entry.pendingApproval
            entry.pendingApproval = null
            entry.abortConnectionHook = null
            entry.activeProcess = null
            entry.steerQueue.clear()
            entry.finished = true
            entry.finishedAtMs = System.currentTimeMillis()
            if (entry.status == STATUS_RUNNING || entry.status == STATUS_AWAITING_APPROVAL) {
                entry.status = if (entry.cancelled.get()) STATUS_FAILED else STATUS_COMPLETED
            }
            if (activeRuns[entry.runId] === entry) {
                activeRuns.remove(entry.runId)
            }
            if (activeRunsBySession[entry.sessionId] === entry) {
                activeRunsBySession.remove(entry.sessionId)
            }
            if (entry.runId !in activeRuns) recentFinished[entry.runId] = entry
            pruneRecentFinishedLocked()
            subscribersToClose = entry.subscribers.toList()
            entry.subscribers.clear()
        }
        if (pending != null) {
            dismissApprovalNotification(pending.approvalId)
            pending.deferred.complete(ApprovalDecision(approved = false, reason = "Run finished."))
        }
        notifySubscribersClosed(subscribersToClose)
        if (synchronized(lock) { entry.runId !in activeRuns }) {
            runCatching { onRunFinished?.invoke(entry.runId) }
        }
    }

    private fun notifySubscribersClosed(subscribers: List<RunSubscriber>) {
        for (sub in subscribers) {
            sub.onClose?.let { cb -> runCatching { cb.invoke() } }
        }
    }

    private fun dismissApprovalNotification(approvalId: String) {
        runCatching { onApprovalDismissed?.invoke(approvalId) }
    }

    private fun findActiveEntryLocked(runIdOrSessionId: String): ActiveRunEntry? {
        val key = runIdOrSessionId.trim()
        return activeRuns[key] ?: activeRunsBySession[key]
    }

    private fun pruneRecentFinishedLocked() {
        val now = System.currentTimeMillis()
        val iter = recentFinished.entries.iterator()
        while (iter.hasNext()) {
            val e = iter.next().value
            if (e.finishedAtMs > 0L && now - e.finishedAtMs > FINISHED_RUN_TTL_MS) {
                iter.remove()
            }
        }
        while (recentFinished.size > MAX_RECENT_FINISHED_RUNS) {
            val oldestKey = recentFinished.keys.firstOrNull() ?: break
            recentFinished.remove(oldestKey)
        }
    }

    companion object {
        const val STATUS_RUNNING = "running"
        const val STATUS_AWAITING_APPROVAL = "awaiting_approval"
        const val STATUS_COMPLETED = "completed"
        const val STATUS_FAILED = "failed"
        const val MAX_BUFFERED_EVENTS_PER_RUN = 1024
        private const val FINISHED_RUN_TTL_MS = 60_000L
        private const val MAX_RECENT_FINISHED_RUNS = 32
        private const val MAX_STEER_QUEUE = 16
    }
}
