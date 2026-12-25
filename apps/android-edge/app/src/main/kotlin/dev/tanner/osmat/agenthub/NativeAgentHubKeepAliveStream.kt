package dev.tanner.osmat.agenthub

import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.security.SecureConfigStore
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URI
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

    val isRunning: Boolean
        get() = running.get()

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
        authPaused.set(false)
        redirectPaused.set(false)
        if (clearBuffer) {
            upstreamConnected.set(false)
            synchronized(ringLock) {
                clearRingAndCursorsLocked()
                sessionGeneration.incrementAndGet()
            }
            disconnectClients()
        }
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
            transientDisconnectedSinceNanos = null
            bumpGenerationAndDisconnectClients()
            interruptUpstream()
            signalConnectWaiters()
            return
        }
        if (!prev) {
            redirectPaused.set(false)
            if (running.get() && !authPaused.get()) initialConnectPending.set(true)
            signalWake()
        } else if (forceRefresh) {
            redirectPaused.set(false)
            if (running.get() && !authPaused.get()) initialConnectPending.set(true)
            interruptUpstream()
        }
    }

    /** Updates screen interactivity from `ACTION_SCREEN_ON` / `ACTION_SCREEN_OFF`. */
    fun setScreenInteractive(interactive: Boolean) {
        val prev = screenInteractive.getAndSet(interactive)
        if (interactive && !prev) {
            backoffResetRequested.set(true)
            signalWake()
            if (upstreamConnected.get()) subscribers.forEach { it.onHeartbeat() }
        }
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

    private fun elapsedTransientDisconnectMs(): Long? {
        val sinceNanos = transientDisconnectedSinceNanos ?: return null
        return TimeUnit.NANOSECONDS.toMillis((System.nanoTime() - sinceNanos).coerceAtLeast(0L))
    }

    private fun computeClientPollTimeoutMs(): Long {
        if (upstreamConnected.get()) return backoffPolicy.heartbeatIntervalMs(screenInteractive.get())
        val elapsedMs = elapsedTransientDisconnectMs() ?: return MIN_GRACE_POLL_MS
        return NativeAgentHubStreamPolicy.remainingTransientGraceMs(elapsedMs).coerceAtLeast(MIN_GRACE_POLL_MS)
    }

    private fun isTransientGraceExpired(): Boolean {
        val elapsedMs = elapsedTransientDisconnectMs() ?: return true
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

            val headerBytes = NativeAgentHubStreamPolicy.buildLoopbackSseResponseHeader(
                replayEpoch = snapshot.replayEpoch,
                loopbackHost = loopbackHost,
                boundPort = boundPort,
            )
            clientOutput.write(headerBytes)

            var lastSentSeq = 0L
            for (evt in snapshot.events) {
                clientOutput.write(evt.wireBytes)
                if (evt.localSeq > lastSentSeq) lastSentSeq = evt.localSeq
            }
            if (snapshot.events.isEmpty() && afterCursor.isNullOrBlank()) {
                val cur = snapshot.currentCursor
                if (!cur.isNullOrBlank() && cur.toLongOrNull() != null) {
                    clientOutput.write(": cursor $cur\n\n".toByteArray(StandardCharsets.UTF_8))
                }
            }
            clientOutput.flush()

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
                val firstEvt = (first as ClientSignal.Event).evt
                if (firstEvt.localSeq > lastSentSeq) {
                    if (NativeAgentHubStreamPolicy.hasSequenceGap(lastSentSeq, firstEvt.localSeq)) break
                    clientOutput.write(firstEvt.wireBytes)
                    lastSentSeq = firstEvt.localSeq
                }
                var closed = false
                while (true) {
                    if (pending.isOverflowed) {
                        closed = true
                        break
                    }
                    val next = pending.poll() ?: break
                    if (next is ClientSignal.Close || pending.isOverflowed) {
                        closed = true
                        break
                    }
                    if (next is ClientSignal.Heartbeat) continue
                    val nextEvt = (next as ClientSignal.Event).evt
                    if (nextEvt.localSeq > lastSentSeq) {
                        if (NativeAgentHubStreamPolicy.hasSequenceGap(lastSentSeq, nextEvt.localSeq)) {
                            closed = true
                            break
                        }
                        clientOutput.write(nextEvt.wireBytes)
                        lastSentSeq = nextEvt.localSeq
                    }
                }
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
            if (cleanId != null) {
                lastUpstreamEventId = cleanId
            }
            if (cursorVal != null) {
                val prev = lastNumericCursor
                if (prev == null || cursorVal >= prev) {
                    lastNumericCursor = cursorVal
                }
            }
            if (wireBytes.size > maxSingleFrameBytes) {
                // Frame exceeds single-frame cache limit: do not retain in ring; mark gap so
                // reconnecting clients with older cursors fall back to upstream instead of dropping it.
                clearRingOnlyLocked()
                ringEvicted = true
            } else {
                while (
                    ring.isNotEmpty() &&
                    (ring.size >= maxRingCapacity || ringTotalBytes + wireBytes.size > maxRingBytes)
                ) {
                    val evicted = ring.removeFirst()
                    ringTotalBytes = (ringTotalBytes - evicted.wireBytes.size).coerceAtLeast(0)
                    ringEvicted = true
                }
                if (wireBytes.size <= maxRingBytes && maxRingCapacity > 0) {
                    ring.addLast(created)
                    ringTotalBytes += wireBytes.size
                    oldestRetainedCursor = ring.firstOrNull { it.cursorValue != null }?.cursorValue
                } else {
                    clearRingOnlyLocked()
                    ringEvicted = true
                }
            }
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
            try {
                conn = (URI(targetUrl).toURL().openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    instanceFollowRedirects = false
                    connectTimeout = CONNECT_TIMEOUT_MS
                    readTimeout = AgentHubGatewayClient.SSE_READ_TIMEOUT_MS
                    setRequestProperty("Accept", "text/event-stream")
                    setRequestProperty("Accept-Encoding", "identity")
                    setRequestProperty("Cache-Control", "no-cache")
                    if (!sentCursor.isNullOrBlank()) {
                        setRequestProperty("Last-Event-ID", sentCursor)
                    }
                    agentHubClient.attachCredentials(this, validated.isHttps, cfg)
                }
                activeConnection = conn
                val code = LoopbackHttpSupport.readResponseCodeSafely(conn)
                if (code < 100) {
                    throw java.io.IOException("Upstream closed before HTTP status (code=$code)")
                }
                if (code !in 200..299) {
                    val retryAfterHeader = runCatching { conn.getHeaderField("Retry-After") }.getOrNull()
                    resetFailedConnectState(conn)
                    transientFailedRetries = 0
                    val maxRetryAfterMs = backoffPolicy.maxBackoffMs(screenInteractive.get())
                    when (val directive = NativeAgentHubStreamPolicy.classifyNon2xx(code, retryAfterHeader, maxRetryAfterMs = maxRetryAfterMs)) {
                        UpstreamHttpDirective.PauseAuth -> {
                            authPaused.set(true)
                            bumpGenerationAndDisconnectClients()
                            signalConnectWaiters()
                            continue
                        }
                        UpstreamHttpDirective.PauseRedirect -> {
                            redirectPaused.set(true)
                            bumpGenerationAndDisconnectClients()
                            signalConnectWaiters()
                            continue
                        }
                        UpstreamHttpDirective.ResetCursorAndRetry -> {
                            synchronized(ringLock) { clearRingAndCursorsLocked() }
                            bumpGenerationAndDisconnectClients()
                            signalConnectWaiters()
                            if (!running.get()) break
                            if (hadCursorOrEpoch) {
                                reconnectCount.incrementAndGet()
                                backoffMs = backoffPolicy.initialBackoffMs
                                continue
                            }
                            backoffMs = recordAndWaitBackoff(backoffMs, null, seqBefore)
                            continue
                        }
                        is UpstreamHttpDirective.DisconnectAndBackoff -> {
                            bumpGenerationAndDisconnectClients()
                            signalConnectWaiters()
                            if (!running.get()) break
                            backoffMs = recordAndWaitBackoff(backoffMs, directive.retryAfterMs, seqBefore)
                            continue
                        }
                        UpstreamHttpDirective.BackoffOnly -> {
                            signalConnectWaiters()
                            if (!running.get()) break
                            backoffMs = recordAndWaitBackoff(backoffMs, null, seqBefore)
                            continue
                        }
                    }
                }

                val invalidSseErr = AgentHubResponseValidator.validateSseContentTypeErrorJson(conn.contentType)
                if (invalidSseErr != null) {
                    resetFailedConnectState(conn)
                    transientFailedRetries = 0
                    bumpGenerationAndDisconnectClients()
                    signalConnectWaiters()
                    if (!running.get()) break
                    backoffMs = recordAndWaitBackoff(backoffMs, null, seqBefore)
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
                                    if (effectiveId != null) {
                                        lastUpstreamEventId = effectiveId
                                        effectiveId.toLongOrNull()?.takeIf { it >= 0L }?.let { c ->
                                            if (lastNumericCursor == null || c >= lastNumericCursor!!) lastNumericCursor = c
                                        }
                                    }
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
                if (connectedAtMs > 0L && running.get() && networkAvailable.get() && !isPaused() &&
                    sessionGeneration.get() == loopGeneration
                ) {
                    transientDisconnectedSinceNanos = System.nanoTime()
                }
                upstreamConnected.set(false)
                upstreamConnecting.set(false)
                initialConnectPending.set(false)
                activeConnection = null
                runCatching { conn?.disconnect() }
                signalConnectWaiters()
            }

            if (!running.get()) break
            reconnectCount.incrementAndGet()
            if (networkAvailable.get() && !isPaused()) {
                val nowNanos = System.nanoTime()
                if (connectedAtMs > 0L) {
                    transientFailedRetries = 0
                    subscribers.forEach { it.onHeartbeat() }
                } else {
                    val sinceNanos = transientDisconnectedSinceNanos
                    if (sinceNanos != null) {
                        transientFailedRetries += 1
                        val elapsedMs = TimeUnit.NANOSECONDS.toMillis((nowNanos - sinceNanos).coerceAtLeast(0L))
                        if (NativeAgentHubStreamPolicy.shouldDisconnectAfterTransientFailure(elapsedMs, transientFailedRetries)) {
                            transientDisconnectedSinceNanos = null
                            bumpGenerationAndDisconnectClients()
                        }
                    }
                }
            }
            val resetNow = backoffResetRequested.getAndSet(false)
            val baseDelay = if (resetNow || receivedAnyFrame || (connectedAtMs > 0L && System.currentTimeMillis() - connectedAtMs >= 10_000L)) {
                backoffMs = backoffPolicy.initialBackoffMs
                backoffPolicy.initialBackoffMs
            } else {
                backoffMs
            }
            val delayMs = backoffPolicy.retryDelayMs(baseDelay, null, screenInteractive.get())
            waitInterruptibly(delayMs, seqBefore)
            val sinceAfterWait = transientDisconnectedSinceNanos
            if (sinceAfterWait != null) {
                val elapsedAfterWaitMs = TimeUnit.NANOSECONDS.toMillis((System.nanoTime() - sinceAfterWait).coerceAtLeast(0L))
                if (NativeAgentHubStreamPolicy.shouldDisconnectAfterTransientFailure(elapsedAfterWaitMs, transientFailedRetries)) {
                    transientDisconnectedSinceNanos = null
                    bumpGenerationAndDisconnectClients()
                }
            }
            backoffMs = backoffPolicy.advanceBackoffMs(backoffMs, screenInteractive.get(), backoffResetRequested.getAndSet(false))
        }
    }

    private fun resetFailedConnectState(conn: HttpURLConnection) {
        upstreamConnected.set(false)
        upstreamConnecting.set(false)
        initialConnectPending.set(false)
        runCatching { conn.disconnect() }
        activeConnection = null
        transientDisconnectedSinceNanos = null
    }

    private fun recordAndWaitBackoff(currentBackoffMs: Long, retryAfterMs: Long?, seqBefore: Long): Long {
        reconnectCount.incrementAndGet()
        val active = if (backoffResetRequested.getAndSet(false)) backoffPolicy.initialBackoffMs else currentBackoffMs
        val delayMs = backoffPolicy.retryDelayMs(active, retryAfterMs, screenInteractive.get())
        waitInterruptibly(delayMs, seqBefore)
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
