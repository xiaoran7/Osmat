package dev.tanner.osmat.agenthub

import dev.tanner.osmat.security.SecureConfigStore
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.HttpURLConnection
import java.nio.charset.StandardCharsets
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Native Kotlin persistent upstream SSE relay hosted inside `OsmatKeepAliveService`.
 * Keeps the AgentHub `/v3/remote/stream` socket alive across Android WebView backgrounding
 * and screen-off periods, buffering recent SSE wire frames in a byte-bounded ring buffer
 * so foreground resume catches up in `< 20ms` without dropping events or spoofing `200 OK`.
 *
 * Author: Tanner
 */
class NativeAgentHubKeepAliveStream(
    private val configStore: SecureConfigStore,
    private val agentHubClient: AgentHubGatewayClient,
    private val maxRingCapacity: Int = DEFAULT_RING_CAPACITY,
    private val maxRingBytes: Int = DEFAULT_MAX_RING_BYTES,
    private val maxSingleFrameBytes: Int = DEFAULT_MAX_SINGLE_FRAME_BYTES,
    private val clientQueueCapacity: Int = maxRingCapacity.coerceAtLeast(16) + 8,
    private val backoffPolicy: NativeAgentHubScreenBackoffPolicy = NativeAgentHubScreenBackoffPolicy(),
    private val nowNanos: () -> Long = System::nanoTime,
) : AutoCloseable {

    class BufferedSseEvent(
        val localSeq: Long,
        val upstreamId: String?,
        val eventName: String?,
        val wireBytes: ByteArray,
        val cursorValue: Long? = upstreamId?.toLongOrNull(),
    ) {
        fun wireText(): String = String(wireBytes, StandardCharsets.UTF_8)
    }

    data class KeepAliveTelemetry(
        val running: Boolean,
        val upstreamConnected: Boolean,
        val bufferedCount: Int,
        val lastEventId: String?,
        val replayEpoch: String?,
        val reconnectCount: Int,
        val bufferedBytes: Int = 0,
        val sessionGeneration: Long = 1L,
        val authPaused: Boolean = false,
        val networkAvailable: Boolean = true,
    )

    private sealed interface ClientSignal {
        class Event(val evt: BufferedSseEvent) : ClientSignal
        object Heartbeat : ClientSignal
        object Close : ClientSignal
    }

    private class ClientSubscriber(
        val onEvent: (BufferedSseEvent) -> Unit,
        val onInvalidate: () -> Unit,
        val onHeartbeat: () -> Unit,
    )

    private data class ReplaySnapshot(
        val events: List<BufferedSseEvent>,
        val replayEpoch: String?,
        val currentCursor: String?,
        val generation: Long,
        val watermarkSeq: Long,
    )

    private val running = AtomicBoolean(false)
    private val upstreamConnected = AtomicBoolean(false)
    private val upstreamConnecting = AtomicBoolean(false)
    private val initialConnectPending = AtomicBoolean(false)
    private val authPaused = AtomicBoolean(false)
    private val redirectPaused = AtomicBoolean(false)
    private val networkAvailable = AtomicBoolean(true)
    private val screenInteractive = AtomicBoolean(true)
    private val backoffResetRequested = AtomicBoolean(false)
    private val forcedHandoverRequested = AtomicBoolean(false)
    private val reconnectCount = AtomicInteger(0)
    private val nextLocalSeq = AtomicLong(1L)
    private val sessionGeneration = AtomicLong(1L)

    private val wakeLock = ReentrantLock()
    private val wakeCondition = wakeLock.newCondition()
    private var wakeSeq: Long = 0L

    private val connectLock = ReentrantLock()
    private val connectCondition = connectLock.newCondition()

    private val ringLock = Any()
    private val ring = ArrayDeque<BufferedSseEvent>(minOf(maxRingCapacity.coerceAtLeast(1), 256))
    private var ringTotalBytes: Int = 0
    private var ringEvicted: Boolean = false
    private var oldestRetainedCursor: Long? = null
    private var lastNumericCursor: Long? = null
    private val subscribers = CopyOnWriteArraySet<ClientSubscriber>()

    @Volatile
    private var workerThread: Thread? = null

    @Volatile
    private var activeConnection: HttpURLConnection? = null

    @Volatile
    private var lastUpstreamEventId: String? = null

    @Volatile
    private var lastReplayEpoch: String? = null

    @Volatile
    private var transientDisconnectedSinceNanos: Long? = null

    @Volatile
    private var cooldownUntilNanos: Long = 0L

    val isRunning: Boolean
        get() = running.get()

    fun activeCooldownRetryAfterSeconds(): Long? {
        if (!running.get() || isPaused() || !networkAvailable.get()) return null
        return NativeAgentHubStreamPolicy.remainingCooldownSeconds(cooldownUntilNanos, nowNanos())
    }

    private fun isPaused(): Boolean = authPaused.get() || redirectPaused.get()

    fun telemetry(): KeepAliveTelemetry {
        val (count, bytes) = synchronized(ringLock) { ring.size to ringTotalBytes }
        return KeepAliveTelemetry(
            running = running.get(),
            upstreamConnected = upstreamConnected.get(),
            bufferedCount = count,
            lastEventId = lastUpstreamEventId,
            replayEpoch = lastReplayEpoch,
            reconnectCount = reconnectCount.get(),
            bufferedBytes = bytes,
            sessionGeneration = sessionGeneration.get(),
            authPaused = isPaused(),
            networkAvailable = networkAvailable.get(),
        )
    }

    @Synchronized
    fun start() {
        if (!running.compareAndSet(false, true)) return
        authPaused.set(false)
        redirectPaused.set(false)
        initialConnectPending.set(true)
        workerThread = Thread({ runUpstreamLoop() }, "osmat-native-ah-sse").apply {
            isDaemon = true
            start()
        }
    }

    @Synchronized
    fun stop() {
        if (!running.compareAndSet(true, false)) return
        upstreamConnected.set(false)
        upstreamConnecting.set(false)
        initialConnectPending.set(false)
        transientDisconnectedSinceNanos = null
        cooldownUntilNanos = 0L
        bumpGenerationAndDisconnectClients()
        signalConnectWaiters()
        interruptUpstream()
        workerThread?.interrupt()
        workerThread = null
    }

    override fun close() {
        stop()
        subscribers.clear()
    }

    /**
     * Triggered on network switch or credential/config change.
     * When [clearBuffer] is true, clears ring/cursor/epoch, bumps `sessionGeneration`,
     * and disconnects all attached loopback WebView streams so they reconnect with fresh state.
     */
    fun refreshConnection(clearBuffer: Boolean = false) {
        if (clearBuffer) upstreamConnected.set(false)
        cooldownUntilNanos = 0L
        synchronized(ringLock) {
            authPaused.set(false)
            redirectPaused.set(false)
            if (clearBuffer) {
                clearRingAndCursorsLocked()
                sessionGeneration.incrementAndGet()
            }
        }
        if (clearBuffer) disconnectClients()
        if (running.get() && networkAvailable.get()) {
            initialConnectPending.set(true)
        }
        interruptUpstream()
        signalConnectWaiters()
    }

    /** Updates network availability from `ConnectivityManager.NetworkCallback`. */
    fun setNetworkAvailable(available: Boolean, forceRefresh: Boolean = false) {
        val prev = networkAvailable.getAndSet(available)
        if (!available) {
            upstreamConnected.set(false)
            upstreamConnecting.set(false)
            initialConnectPending.set(false)
            forcedHandoverRequested.set(false)
            transientDisconnectedSinceNanos = null
            cooldownUntilNanos = 0L
            bumpGenerationAndDisconnectClients()
            interruptUpstream()
            signalConnectWaiters()
            return
        }
        if (!prev || forceRefresh) {
            synchronized(ringLock) { redirectPaused.set(false) }
            if (forceRefresh) {
                backoffResetRequested.set(true)
                forcedHandoverRequested.set(true)
            }
            if (running.get() && !authPaused.get()) initialConnectPending.set(true)
            if (!prev) signalWake() else interruptUpstream()
        }
    }

    /** Updates screen interactivity from `ACTION_SCREEN_ON` / `ACTION_SCREEN_OFF`. */
    fun setScreenInteractive(interactive: Boolean) {
        val prev = screenInteractive.getAndSet(interactive)
        if (!interactive || prev) return
        if (NativeAgentHubStreamPolicy.shouldWakeOnScreenInteractive(interactive, prev, cooldownUntilNanos, nowNanos())) {
            backoffResetRequested.set(true)
            signalWake()
        }
        if (upstreamConnected.get()) subscribers.forEach { it.onHeartbeat() }
    }

    private fun currentWakeSeq(): Long = wakeLock.withLock { wakeSeq }

    private fun signalWake() {
        wakeLock.withLock {
            wakeSeq += 1L
            wakeCondition.signalAll()
        }
    }

    private fun signalConnectWaiters() {
        connectLock.withLock {
            connectCondition.signalAll()
        }
    }

    private fun interruptUpstream() {
        runCatching { activeConnection?.disconnect() }
        signalWake()
    }

    private fun disconnectClients() {
        for (sub in subscribers) {
            runCatching { sub.onInvalidate() }
        }
    }

    private fun bumpGenerationAndDisconnectClients() {
        sessionGeneration.incrementAndGet()
        disconnectClients()
    }

    private fun clearRingOnlyLocked() {
        ring.clear()
        ringTotalBytes = 0
        oldestRetainedCursor = null
    }

    private fun clearRingAndCursorsLocked() {
        clearRingOnlyLocked()
        ringEvicted = false
        lastNumericCursor = null
        lastUpstreamEventId = null
        lastReplayEpoch = null
    }

    private fun computeClientPollTimeoutMs(): Long = NativeAgentHubStreamPolicy.computeClientPollTimeoutMs(
        upstreamConnected = upstreamConnected.get(),
        heartbeatIntervalMs = backoffPolicy.heartbeatIntervalMs(screenInteractive.get()),
        transientDisconnectedSinceNanos = transientDisconnectedSinceNanos,
        minGracePollMs = MIN_GRACE_POLL_MS,
        nowNanos = nowNanos(),
    )

    private fun disconnectIfTransientGraceExpired(failedRetries: Int) {
        val elapsedMs = NativeAgentHubStreamPolicy.elapsedMsSince(transientDisconnectedSinceNanos, nowNanos()) ?: return
        if (NativeAgentHubStreamPolicy.shouldDisconnectAfterTransientFailure(elapsedMs, failedRetries)) {
            transientDisconnectedSinceNanos = null
            bumpGenerationAndDisconnectClients()
        }
    }

    private fun isTransientGraceExpired(): Boolean {
        val elapsedMs = NativeAgentHubStreamPolicy.elapsedMsSince(transientDisconnectedSinceNanos, nowNanos()) ?: return true
        return NativeAgentHubStreamPolicy.remainingTransientGraceMs(elapsedMs) <= 0L
    }

    private fun waitForUpstreamReady(timeoutMs: Long): Boolean {
        if (upstreamConnected.get()) return true
        val deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        connectLock.withLock {
            while (
                running.get() &&
                !upstreamConnected.get() &&
                !isPaused() &&
                networkAvailable.get() &&
                (upstreamConnecting.get() || initialConnectPending.get())
            ) {
                val remaining = deadlineNanos - System.nanoTime()
                if (remaining <= 0L) break
                runCatching { connectCondition.awaitNanos(remaining) }
            }
        }
        return upstreamConnected.get()
    }

    /**
     * Serves a WebView loopback SSE client directly from the native ring buffer + live fan-out.
     * Returns `false` BEFORE writing any response bytes whenever upstream is unauthenticated,
     * disconnected, epoch-mismatched, or missing required replay history — letting the caller
     * fall back to direct upstream proxy (`400`/`401`/`403`/`502` or full upstream replay).
     */
    fun serveClientStream(
        afterCursor: String?,
        clientOutput: OutputStream,
        loopbackHost: String,
        boundPort: Int,
        requestedEpoch: String? = null,
    ): Boolean {
        if (!running.get() || isPaused() || !networkAvailable.get()) return false
        val cfg = configStore.getAgentHubConfig()
        val validated = AgentHubGatewayClient.validateBaseUrl(cfg.baseUrl) ?: return false
        val hasAuth = cfg.token.isNotBlank() || cfg.cookie.isNotBlank()
        if (validated.baseUrl.isBlank() || !hasAuth) return false
        if (!waitForUpstreamReady(INITIAL_CONNECT_WAIT_MS)) return false

        val pending = FailFastSseQueue<ClientSignal>(
            LinkedBlockingQueue(clientQueueCapacity.coerceAtLeast(1)),
            ClientSignal.Close,
        )
        val subscriber = ClientSubscriber(
            onEvent = { evt -> pending.offerEvent(ClientSignal.Event(evt)) },
            onInvalidate = { pending.invalidate() },
            onHeartbeat = { pending.offerControl(ClientSignal.Heartbeat) },
        )
        subscribers.add(subscriber)
        try {
            val snapshot = snapshotReplay(afterCursor, requestedEpoch) ?: return false
            if (!running.get() || !upstreamConnected.get() || sessionGeneration.get() != snapshot.generation) {
                return false
            }

            var lastSentSeq = NativeAgentHubStreamPolicy.writeLoopbackSseSnapshot(
                clientOutput = clientOutput,
                replayEpoch = snapshot.replayEpoch,
                loopbackHost = loopbackHost,
                boundPort = boundPort,
                events = snapshot.events,
                afterCursor = afterCursor,
                currentCursor = snapshot.currentCursor,
                initialLastSentSeq = snapshot.watermarkSeq,
            )

            val myGen = snapshot.generation
            while (running.get() && sessionGeneration.get() == myGen && !pending.isOverflowed) {
                val first = pending.poll(computeClientPollTimeoutMs(), TimeUnit.MILLISECONDS)
                if (pending.isOverflowed) break
                if (first == null || first is ClientSignal.Heartbeat) {
                    if (!running.get() || sessionGeneration.get() != myGen) break
                    if (upstreamConnected.get()) {
                        clientOutput.write(HEARTBEAT_COMMENT_BYTES)
                        clientOutput.flush()
                    } else if (isTransientGraceExpired()) {
                        break
                    }
                    continue
                }
                if (first is ClientSignal.Close) break
                var item: ClientSignal? = first
                var closed = false
                while (item != null) {
                    if (pending.isOverflowed || item is ClientSignal.Close) {
                        closed = true
                        break
                    }
                    if (item is ClientSignal.Event) {
                        val evt = item.evt
                        if (evt.localSeq > lastSentSeq) {
                            if (NativeAgentHubStreamPolicy.hasSequenceGap(lastSentSeq, evt.localSeq)) {
                                closed = true
                                break
                            }
                            clientOutput.write(evt.wireBytes)
                            lastSentSeq = evt.localSeq
                        }
                    }
                    item = pending.poll()
                }
                if (pending.isOverflowed) closed = true
                clientOutput.flush()
                if (closed) break
            }
        } catch (_: Exception) {
            // Loopback client disconnected (e.g. WebView frozen in background); upstream remains alive.
        } finally {
            subscribers.remove(subscriber)
        }
        return true
    }

    /**
     * Returns buffered events strictly after [afterCursor] for [requestedEpoch], or `null` if
     * the epoch mismatches or [afterCursor] predates the retained ring buffer (eviction/gap),
     * signaling callers to fall back to direct upstream replay/resync.
     */
    internal fun replayEventsAfter(
        afterCursor: String?,
        requestedEpoch: String? = null,
    ): List<BufferedSseEvent>? = synchronized(ringLock) {
        replayEventsAfterLocked(afterCursor, requestedEpoch)
    }

    private fun snapshotReplay(afterCursor: String?, requestedEpoch: String?): ReplaySnapshot? =
        synchronized(ringLock) {
            val events = replayEventsAfterLocked(afterCursor, requestedEpoch) ?: return null
            ReplaySnapshot(
                events = events,
                replayEpoch = lastReplayEpoch,
                currentCursor = lastUpstreamEventId,
                generation = sessionGeneration.get(),
                watermarkSeq = NativeAgentHubStreamPolicy.resolveSnapshotWatermarkSeq(ring.lastOrNull()?.localSeq, (nextLocalSeq.get() - 1L).coerceAtLeast(0L)),
            )
        }

    private fun replayEventsAfterLocked(
        afterCursor: String?,
        requestedEpoch: String?,
    ): List<BufferedSseEvent>? = NativeAgentHubStreamPolicy.selectReplayEvents(
        ring = ring.toList(),
        afterCursor = afterCursor,
        requestedEpoch = requestedEpoch,
        currentEpoch = lastReplayEpoch,
        ringEvicted = ringEvicted,
        lastNumericCursor = lastNumericCursor,
        oldestRetainedCursor = oldestRetainedCursor,
    )

    private fun updateCursorLocked(rawId: String?, cursorVal: Long? = rawId?.toLongOrNull()?.takeIf { it >= 0L }) {
        if (rawId != null) lastUpstreamEventId = rawId
        if (cursorVal != null) lastNumericCursor = maxOf(lastNumericCursor ?: 0L, cursorVal)
    }

    private fun recordAndBroadcast(
        upstreamId: String?,
        eventName: String?,
        wireBytes: ByteArray,
        expectedGeneration: Long,
    ): Boolean {
        val cleanId = upstreamId?.trim()?.takeIf { it.isNotEmpty() }
        val cursorVal = cleanId?.toLongOrNull()?.takeIf { it >= 0L }
        val evt = synchronized(ringLock) {
            if (sessionGeneration.get() != expectedGeneration) return false
            val created = BufferedSseEvent(
                localSeq = nextLocalSeq.getAndIncrement(),
                upstreamId = cleanId,
                eventName = eventName,
                wireBytes = wireBytes,
                cursorValue = cursorVal,
            )
            updateCursorLocked(cleanId, cursorVal)
            val (nextBytes, nextEvicted, nextOldest) = NativeAgentHubStreamPolicy.appendToRingBuffer(
                ring = ring,
                created = created,
                currentTotalBytes = ringTotalBytes,
                currentlyEvicted = ringEvicted,
                maxRingCapacity = maxRingCapacity,
                maxRingBytes = maxRingBytes,
                maxSingleFrameBytes = maxSingleFrameBytes,
            )
            ringTotalBytes = nextBytes
            ringEvicted = nextEvicted
            oldestRetainedCursor = nextOldest
            created
        }
        if (sessionGeneration.get() != expectedGeneration) return false
        for (sub in subscribers) {
            runCatching { sub.onEvent(evt) }
        }
        return true
    }

    private fun buildUpstreamStreamUrl(baseUrl: String): Pair<String, String?> {
        val (cursor, epoch) = synchronized(ringLock) { lastUpstreamEventId to lastReplayEpoch }
        return NativeAgentHubStreamPolicy.buildUpstreamStreamUrl(baseUrl, cursor, epoch)
    }

    private fun parkUpstreamLoop(delayMs: Long, seqBefore: Long) {
        upstreamConnected.set(false)
        upstreamConnecting.set(false)
        initialConnectPending.set(false)
        transientDisconnectedSinceNanos = null
        signalConnectWaiters()
        waitInterruptibly(delayMs, seqBefore)
    }

    private fun runUpstreamLoop() {
        var backoffMs = backoffPolicy.initialBackoffMs
        var transientFailedRetries = 0
        while (running.get()) {
            val seqBefore = currentWakeSeq()
            if (!networkAvailable.get() || isPaused()) {
                transientFailedRetries = 0
                parkUpstreamLoop(0L, seqBefore)
                backoffMs = backoffPolicy.initialBackoffMs
                continue
            }

            val cfg = configStore.getAgentHubConfig()
            val validated = AgentHubGatewayClient.validateBaseUrl(cfg.baseUrl)
            val hasAuth = cfg.token.isNotBlank() || cfg.cookie.isNotBlank()
            if (validated == null || !hasAuth) {
                transientFailedRetries = 0
                parkUpstreamLoop(backoffPolicy.unconfiguredIdleMs(screenInteractive.get()), seqBefore)
                backoffMs = backoffPolicy.initialBackoffMs
                continue
            }

            var loopGeneration = sessionGeneration.get()
            val (targetUrl, sentCursor) = buildUpstreamStreamUrl(validated.baseUrl)
            val hadCursorOrEpoch = sentCursor != null || lastReplayEpoch != null
            var conn: HttpURLConnection? = null
            var receivedAnyFrame = false
            var connectedAtMs = 0L
            upstreamConnecting.set(true)
            forcedHandoverRequested.set(false)
            try {
                conn = NativeAgentHubStreamPolicy.openUpstreamSseConnection(
                    targetUrl = targetUrl,
                    connectTimeoutMs = CONNECT_TIMEOUT_MS,
                    sentCursor = sentCursor,
                ) { c -> agentHubClient.attachCredentials(c, validated.isHttps, cfg) }
                if (!assignActiveConnectionIfCurrent(conn, loopGeneration)) {
                    backoffMs = backoffPolicy.initialBackoffMs
                    continue
                }
                val code = AgentHubHttpCancelSupport.readResponseCodeWithWatchdog(conn, agentHubClient.ssePreHeaderTimeoutMs)
                if (code !in 200..299) {
                    val retryAfterHeader = runCatching { conn.getHeaderField("Retry-After") }.getOrNull()
                    resetFailedConnectState(conn, loopGeneration)
                    transientFailedRetries = 0
                    val result = NativeAgentHubStreamPolicy.applyFencedNon2xxDirective(
                        code = code,
                        retryAfterHeader = retryAfterHeader,
                        maxRetryAfterMs = backoffPolicy.maxRetryAfterMs,
                        hadCursorOrEpoch = hadCursorOrEpoch,
                        isCurrentGeneration = { sessionGeneration.get() == loopGeneration },
                        withStateLock = { block -> synchronized(ringLock) { block() } },
                        onPauseAuth = { authPaused.set(true) },
                        onPauseRedirect = { redirectPaused.set(true) },
                        onClearRingAndCursors = { clearRingAndCursorsLocked() },
                        onBumpGenerationLocked = { sessionGeneration.incrementAndGet() },
                        onDisconnectClients = { disconnectClients() },
                        onSignalConnectWaiters = { signalConnectWaiters() },
                    )
                    when (result.action) {
                        Non2xxLoopAction.STALE_DISCARDED -> {
                            backoffMs = backoffPolicy.initialBackoffMs
                            continue
                        }
                        Non2xxLoopAction.PAUSED -> continue
                        Non2xxLoopAction.RETRY_IMMEDIATE -> {
                            if (!running.get()) break
                            reconnectCount.incrementAndGet()
                            backoffMs = backoffPolicy.initialBackoffMs
                            continue
                        }
                        Non2xxLoopAction.BACKOFF_WAIT -> {
                            if (!running.get()) break
                            backoffMs = recordAndWaitBackoff(backoffMs, result.retryAfterMs, trackCooldown = code == 429 || code == 503)
                            continue
                        }
                    }
                }

                val invalidSseErr = AgentHubResponseValidator.validateSseContentTypeErrorJson(conn.contentType)
                if (invalidSseErr != null) {
                    resetFailedConnectState(conn, loopGeneration)
                    transientFailedRetries = 0
                    val applied = NativeAgentHubStreamPolicy.applyFencedInvalidSse(
                        isCurrentGeneration = { sessionGeneration.get() == loopGeneration },
                        withStateLock = { block -> synchronized(ringLock) { block() } },
                        onBumpGenerationLocked = { sessionGeneration.incrementAndGet() },
                        onDisconnectClients = { disconnectClients() },
                        onSignalConnectWaiters = { signalConnectWaiters() },
                    )
                    if (!applied) {
                        backoffMs = backoffPolicy.initialBackoffMs
                        continue
                    }
                    if (!running.get()) break
                    backoffMs = recordAndWaitBackoff(backoffMs, null)
                    continue
                }

                val epoch = conn.getHeaderField("x-agenthub-replay-epoch")?.trim()?.takeIf { it.isNotEmpty() }
                var epochChanged = false
                var staleGeneration = false
                synchronized(ringLock) {
                    if (sessionGeneration.get() != loopGeneration) {
                        staleGeneration = true
                    } else {
                        val prevEpoch = lastReplayEpoch
                        if (epoch != null && prevEpoch != null && prevEpoch != epoch) {
                            clearRingAndCursorsLocked()
                            lastReplayEpoch = epoch
                            epochChanged = true
                            loopGeneration = sessionGeneration.incrementAndGet()
                        } else if (epoch != null) {
                            lastReplayEpoch = epoch
                        }
                        if (sessionGeneration.get() == loopGeneration) {
                            upstreamConnected.set(true)
                        } else {
                            staleGeneration = true
                        }
                    }
                }
                if (staleGeneration) {
                    continue
                }
                if (epochChanged) {
                    disconnectClients()
                }
                connectedAtMs = System.currentTimeMillis()
                transientDisconnectedSinceNanos = null
                cooldownUntilNanos = 0L
                transientFailedRetries = 0
                upstreamConnecting.set(false)
                initialConnectPending.set(false)
                signalConnectWaiters()
                subscribers.forEach { it.onHeartbeat() }

                BufferedReader(InputStreamReader(conn.inputStream, StandardCharsets.UTF_8)).use { reader ->
                    NativeSseFrameReader.readFrames(
                        reader = reader,
                        isActive = { running.get() && sessionGeneration.get() == loopGeneration },
                        onAnyFrame = { receivedAnyFrame = true },
                        onOverflow = { effectiveId ->
                            var active = false
                            synchronized(ringLock) {
                                if (sessionGeneration.get() == loopGeneration) {
                                    active = true
                                    updateCursorLocked(effectiveId)
                                    clearRingOnlyLocked()
                                    ringEvicted = true
                                    loopGeneration = sessionGeneration.incrementAndGet()
                                }
                            }
                            if (active) disconnectClients()
                            active
                        },
                        onFrame = { effectiveId, eventName, wireBytes ->
                            recordAndBroadcast(effectiveId, eventName, wireBytes, loopGeneration)
                        },
                    )
                }
            } catch (_: Exception) {
                // Socket timeout, network switch, or refresh interruption -> reconnect cleanly
            } finally {
                val stillCurrent = sessionGeneration.get() == loopGeneration
                if (connectedAtMs > 0L && running.get() && networkAvailable.get() && !isPaused() && stillCurrent) {
                    transientDisconnectedSinceNanos = System.nanoTime()
                }
                if (stillCurrent || !running.get() || !networkAvailable.get()) {
                    upstreamConnected.set(false)
                    initialConnectPending.set(false)
                }
                upstreamConnecting.set(false)
                if (activeConnection === conn) activeConnection = null
                runCatching { conn?.disconnect() }
                signalConnectWaiters()
            }

            if (!running.get()) break
            if (sessionGeneration.get() != loopGeneration) {
                backoffMs = backoffPolicy.initialBackoffMs
                continue
            }
            reconnectCount.incrementAndGet()
            val decision = NativeAgentHubStreamPolicy.evaluateReconnectDecision(
                networkAvailable = networkAvailable.get(),
                paused = isPaused(),
                connectedAtMs = connectedAtMs,
                hasTransientDisconnect = transientDisconnectedSinceNanos != null,
                forcedHandover = forcedHandoverRequested.getAndSet(false),
                backoffResetRequested = backoffResetRequested.getAndSet(false),
                receivedAnyFrame = receivedAnyFrame,
            )
            if (decision.shouldNotifyHeartbeat) {
                transientFailedRetries = 0
                subscribers.forEach { it.onHeartbeat() }
            } else if (decision.shouldIncrementTransientRetries) {
                transientFailedRetries += 1
                disconnectIfTransientGraceExpired(transientFailedRetries)
            }
            if (decision.shouldResetBackoff) backoffMs = backoffPolicy.initialBackoffMs
            if (decision.skipSleep) continue
            val delayMs = backoffPolicy.retryDelayMs(backoffMs, null, screenInteractive.get())
            waitInterruptibly(delayMs, currentWakeSeq())
            disconnectIfTransientGraceExpired(transientFailedRetries)
            backoffMs = backoffPolicy.advanceBackoffMs(backoffMs, screenInteractive.get(), backoffResetRequested.getAndSet(false))
        }
    }

    private fun assignActiveConnectionIfCurrent(conn: HttpURLConnection, expectedGeneration: Long): Boolean {
        if (!running.get() || sessionGeneration.get() != expectedGeneration) {
            runCatching { conn.disconnect() }
            return false
        }
        activeConnection = conn
        if (!running.get() || sessionGeneration.get() != expectedGeneration) {
            if (activeConnection === conn) activeConnection = null
            runCatching { conn.disconnect() }
            return false
        }
        return true
    }

    private fun resetFailedConnectState(conn: HttpURLConnection, expectedGeneration: Long) {
        val stillCurrent = sessionGeneration.get() == expectedGeneration
        if (stillCurrent || !running.get() || !networkAvailable.get()) {
            upstreamConnected.set(false)
            initialConnectPending.set(false)
            transientDisconnectedSinceNanos = null
        }
        upstreamConnecting.set(false)
        runCatching { conn.disconnect() }
        if (activeConnection === conn) activeConnection = null
    }

    private fun recordAndWaitBackoff(currentBackoffMs: Long, retryAfterMs: Long?, trackCooldown: Boolean = false): Long {
        reconnectCount.incrementAndGet()
        val active = if (backoffResetRequested.getAndSet(false)) backoffPolicy.initialBackoffMs else currentBackoffMs
        val effectiveDelayMs = backoffPolicy.retryDelayMs(active, retryAfterMs, screenInteractive.get()).coerceAtLeast(50L)
        NativeAgentHubStreamPolicy.waitBackoffOrCooldown(
            delayMs = effectiveDelayMs,
            trackCooldown = trackCooldown,
            nowNanos = nowNanos,
            setCooldownDeadline = { cooldownUntilNanos = it },
            getCooldownDeadline = { cooldownUntilNanos },
            shouldContinue = { running.get() && networkAvailable.get() && !isPaused() },
            awaitMs = { ms -> waitInterruptibly(ms, currentWakeSeq()) },
        )
        return backoffPolicy.advanceBackoffMs(active, screenInteractive.get(), backoffResetRequested.getAndSet(false))
    }

    private fun waitInterruptibly(delayMs: Long, expectedWakeSeq: Long) {
        wakeLock.withLock {
            if (!running.get() || wakeSeq != expectedWakeSeq) return
            if (delayMs <= 0L) {
                runCatching { wakeCondition.await() }
            } else {
                runCatching { wakeCondition.await(delayMs.coerceAtLeast(50L), TimeUnit.MILLISECONDS) }
            }
        }
    }

    companion object {
        const val DEFAULT_RING_CAPACITY = 512
        const val DEFAULT_MAX_RING_BYTES = 6 * 1024 * 1024
        const val DEFAULT_MAX_SINGLE_FRAME_BYTES = 512 * 1024
        private const val CONNECT_TIMEOUT_MS = 10_000
        private const val INITIAL_CONNECT_WAIT_MS = 1_500L
        private const val MIN_GRACE_POLL_MS = 50L
        private val HEARTBEAT_COMMENT_BYTES = ": keepalive\n\n".toByteArray(StandardCharsets.UTF_8)

        fun parseRelayQuery(forwardQuery: String): ParsedRelayQuery =
            NativeAgentHubStreamPolicy.parseRelayQuery(forwardQuery)
    }
}
