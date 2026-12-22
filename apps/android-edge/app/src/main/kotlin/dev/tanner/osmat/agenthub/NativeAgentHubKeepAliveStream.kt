package dev.tanner.osmat.agenthub

import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.security.SecureConfigStore
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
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

    data class ParsedRelayQuery(
        val relayAllowed: Boolean,
        val afterCursor: String?,
        val requestedEpoch: String?,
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
    private val networkAvailable = AtomicBoolean(true)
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

    val isRunning: Boolean
        get() = running.get()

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
            authPaused = authPaused.get(),
            networkAvailable = networkAvailable.get(),
        )
    }

    @Synchronized
    fun start() {
        if (!running.compareAndSet(false, true)) return
        authPaused.set(false)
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
        if (clearBuffer) {
            synchronized(ringLock) {
                clearRingAndCursorsLocked()
            }
            bumpGenerationAndDisconnectClients()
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
            interruptUpstream()
            signalConnectWaiters()
            return
        }
        if (!prev) {
            if (running.get()) initialConnectPending.set(true)
            signalWake()
        } else if (forceRefresh) {
            if (running.get()) initialConnectPending.set(true)
            interruptUpstream()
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

    private fun bumpGenerationAndDisconnectClients() {
        sessionGeneration.incrementAndGet()
        for (sub in subscribers) {
            runCatching { sub.onInvalidate() }
        }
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

    private fun waitForUpstreamReady(timeoutMs: Long): Boolean {
        if (upstreamConnected.get()) return true
        val deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        connectLock.withLock {
            while (
                running.get() &&
                !upstreamConnected.get() &&
                !authPaused.get() &&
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
        if (!running.get() || authPaused.get() || !networkAvailable.get()) return false
        val cfg = configStore.getAgentHubConfig()
        val validated = AgentHubGatewayClient.validateBaseUrl(cfg.baseUrl) ?: return false
        val hasAuth = cfg.token.isNotBlank() || cfg.cookie.isNotBlank()
        if (validated.baseUrl.isBlank() || !hasAuth) return false
        if (!waitForUpstreamReady(INITIAL_CONNECT_WAIT_MS)) return false

        val pending = LinkedBlockingQueue<ClientSignal>(maxRingCapacity.coerceAtLeast(16) + 8)
        val subscriber = ClientSubscriber(
            onEvent = { evt ->
                val msg = ClientSignal.Event(evt)
                if (!pending.offer(msg)) {
                    pending.poll()
                    pending.offer(msg)
                }
            },
            onInvalidate = {
                pending.clear()
                pending.offer(ClientSignal.Close)
            },
            onHeartbeat = { pending.offer(ClientSignal.Heartbeat) },
        )
        subscribers.add(subscriber)
        try {
            val snapshot = snapshotReplay(afterCursor, requestedEpoch) ?: return false
            if (!running.get() || !upstreamConnected.get() || sessionGeneration.get() != snapshot.generation) {
                return false
            }

            val replayEpoch = snapshot.replayEpoch
            val header = buildString {
                append("HTTP/1.1 200 OK\r\n")
                append("Content-Type: text/event-stream; charset=utf-8\r\n")
                append("Cache-Control: no-cache, no-transform\r\n")
                append("Connection: keep-alive\r\n")
                if (!replayEpoch.isNullOrBlank() && '\r' !in replayEpoch && '\n' !in replayEpoch) {
                    append("X-AgentHub-Replay-Epoch: ").append(replayEpoch).append("\r\n")
                }
                append("Access-Control-Allow-Origin: http://").append(loopbackHost).append(':').append(boundPort).append("\r\n")
                append("\r\n")
            }
            clientOutput.write(header.toByteArray(StandardCharsets.UTF_8))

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
            while (running.get() && sessionGeneration.get() == myGen) {
                val first = pending.poll(HEARTBEAT_INTERVAL_SEC, TimeUnit.SECONDS)
                if (first == null || first is ClientSignal.Heartbeat) {
                    if (!running.get() || sessionGeneration.get() != myGen) break
                    if (upstreamConnected.get()) {
                        clientOutput.write(HEARTBEAT_COMMENT_BYTES)
                        clientOutput.flush()
                    }
                    continue
                }
                if (first is ClientSignal.Close) break
                val firstEvt = (first as ClientSignal.Event).evt
                if (firstEvt.localSeq > lastSentSeq) {
                    clientOutput.write(firstEvt.wireBytes)
                    lastSentSeq = firstEvt.localSeq
                }
                var closed = false
                while (true) {
                    val next = pending.poll() ?: break
                    if (next is ClientSignal.Close) {
                        closed = true
                        break
                    }
                    if (next is ClientSignal.Heartbeat) continue
                    val nextEvt = (next as ClientSignal.Event).evt
                    if (nextEvt.localSeq > lastSentSeq) {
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
    ): List<BufferedSseEvent>? {
        val reqEpoch = requestedEpoch?.trim()?.takeIf { it.isNotEmpty() }
        val curEpoch = lastReplayEpoch?.trim()?.takeIf { it.isNotEmpty() }
        if (reqEpoch != null && curEpoch != null && reqEpoch != curEpoch) {
            return null
        }
        if (reqEpoch != null && curEpoch == null) {
            return null
        }

        val needle = afterCursor?.trim()?.takeIf { it.isNotEmpty() }
        if (needle == null) {
            return if (ringEvicted) emptyList() else ring.toList()
        }

        val needleNum = needle.toLongOrNull()
        if (needleNum == 0L) {
            return if (ringEvicted) null else ring.toList()
        }

        val list = ring.toList()
        val matchIdx = list.indexOfLast { evt ->
            evt.upstreamId == needle || (needleNum != null && evt.cursorValue == needleNum)
        }
        if (matchIdx >= 0) {
            return if (matchIdx + 1 >= list.size) emptyList() else list.subList(matchIdx + 1, list.size)
        }

        if (needleNum == null) {
            return null
        }
        val latest = lastNumericCursor ?: return null
        if (needleNum > latest) {
            return null
        }
        if (needleNum == latest) {
            if (list.isEmpty()) return emptyList()
            return null
        }

        // needleNum < latest and not directly in ring: only safe if needleNum >= oldestRetainedCursor
        // (i.e. intermediate cursor skipped by server filtering while our retained window spans it).
        val oldest = oldestRetainedCursor ?: return null
        if (needleNum < oldest) {
            return null
        }
        val firstAfterIdx = list.indexOfFirst { it.cursorValue != null && it.cursorValue > needleNum }
        if (firstAfterIdx < 0) return null
        return list.subList(firstAfterIdx, list.size)
    }

    private fun recordAndBroadcast(upstreamId: String?, eventName: String?, wireBytes: ByteArray) {
        val cleanId = upstreamId?.trim()?.takeIf { it.isNotEmpty() }
        val cursorVal = cleanId?.toLongOrNull()?.takeIf { it >= 0L }
        val evt = BufferedSseEvent(
            localSeq = nextLocalSeq.getAndIncrement(),
            upstreamId = cleanId,
            eventName = eventName,
            wireBytes = wireBytes,
            cursorValue = cursorVal,
        )
        synchronized(ringLock) {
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
                    ring.addLast(evt)
                    ringTotalBytes += wireBytes.size
                    oldestRetainedCursor = ring.firstOrNull { it.cursorValue != null }?.cursorValue
                } else {
                    clearRingOnlyLocked()
                    ringEvicted = true
                }
            }
        }
        for (sub in subscribers) {
            runCatching { sub.onEvent(evt) }
        }
    }

    private fun buildUpstreamStreamUrl(baseUrl: String): Pair<String, String?> {
        val (cursor, epoch) = synchronized(ringLock) {
            val c = lastUpstreamEventId?.trim()?.takeIf { it.isNotEmpty() }
            val e = lastReplayEpoch?.trim()?.takeIf { it.isNotEmpty() }
            c to e
        }
        if (cursor == null) {
            return "$baseUrl/v3/remote/stream" to null
        }
        val encCursor = URLEncoder.encode(cursor, StandardCharsets.UTF_8.name())
        val qs = if (epoch != null) {
            val encEpoch = URLEncoder.encode(epoch, StandardCharsets.UTF_8.name())
            "after=$encCursor&epoch=$encEpoch"
        } else {
            "after=$encCursor"
        }
        return "$baseUrl/v3/remote/stream?$qs" to cursor
    }

    private fun runUpstreamLoop() {
        var backoffMs = INITIAL_BACKOFF_MS
        while (running.get()) {
            val seqBefore = currentWakeSeq()
            if (!networkAvailable.get()) {
                upstreamConnected.set(false)
                upstreamConnecting.set(false)
                initialConnectPending.set(false)
                signalConnectWaiters()
                waitInterruptibly(0L, seqBefore)
                backoffMs = INITIAL_BACKOFF_MS
                continue
            }
            if (authPaused.get()) {
                upstreamConnected.set(false)
                upstreamConnecting.set(false)
                initialConnectPending.set(false)
                signalConnectWaiters()
                waitInterruptibly(0L, seqBefore)
                backoffMs = INITIAL_BACKOFF_MS
                continue
            }

            val cfg = configStore.getAgentHubConfig()
            val validated = AgentHubGatewayClient.validateBaseUrl(cfg.baseUrl)
            val hasAuth = cfg.token.isNotBlank() || cfg.cookie.isNotBlank()
            if (validated == null || !hasAuth) {
                upstreamConnected.set(false)
                upstreamConnecting.set(false)
                initialConnectPending.set(false)
                signalConnectWaiters()
                waitInterruptibly(UNCONFIGURED_IDLE_MS, seqBefore)
                backoffMs = INITIAL_BACKOFF_MS
                continue
            }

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
                if (code !in 200..299) {
                    upstreamConnected.set(false)
                    upstreamConnecting.set(false)
                    initialConnectPending.set(false)
                    runCatching { conn.disconnect() }
                    activeConnection = null
                    when (code) {
                        401, 403 -> {
                            authPaused.set(true)
                            bumpGenerationAndDisconnectClients()
                            signalConnectWaiters()
                            continue
                        }
                        400 -> {
                            synchronized(ringLock) { clearRingAndCursorsLocked() }
                            bumpGenerationAndDisconnectClients()
                            signalConnectWaiters()
                            if (hadCursorOrEpoch) {
                                backoffMs = INITIAL_BACKOFF_MS
                                continue
                            }
                        }
                        else -> signalConnectWaiters()
                    }
                    waitInterruptibly(jitteredDelay(backoffMs), seqBefore)
                    backoffMs = (backoffMs * 2).coerceAtMost(MAX_BACKOFF_MS)
                    continue
                }

                val epoch = conn.getHeaderField("x-agenthub-replay-epoch")?.trim()?.takeIf { it.isNotEmpty() }
                var epochChanged = false
                synchronized(ringLock) {
                    val prevEpoch = lastReplayEpoch
                    if (epoch != null && prevEpoch != null && prevEpoch != epoch) {
                        clearRingAndCursorsLocked()
                        lastReplayEpoch = epoch
                        epochChanged = true
                    } else if (epoch != null) {
                        lastReplayEpoch = epoch
                    }
                }
                if (epochChanged) {
                    bumpGenerationAndDisconnectClients()
                }
                connectedAtMs = System.currentTimeMillis()
                upstreamConnected.set(true)
                upstreamConnecting.set(false)
                initialConnectPending.set(false)
                signalConnectWaiters()
                subscribers.forEach { it.onHeartbeat() }

                BufferedReader(InputStreamReader(conn.inputStream, StandardCharsets.UTF_8)).use { reader ->
                    var blockBuf = StringBuilder(256)
                    var curId: String? = null
                    var curCursorComment: String? = null
                    var curEvent: String? = null
                    var hasDataOrEvent = false
                    var hasCursorComment = false
                    var blockOverflowed = false

                    while (running.get()) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) {
                            if (blockBuf.isNotEmpty() || blockOverflowed) {
                                val effectiveId = curId?.takeIf { it.isNotBlank() } ?: curCursorComment
                                if (blockOverflowed) {
                                    receivedAnyFrame = true
                                    synchronized(ringLock) {
                                        if (effectiveId != null) {
                                            lastUpstreamEventId = effectiveId
                                            effectiveId.toLongOrNull()?.takeIf { it >= 0L }?.let { c ->
                                                if (lastNumericCursor == null || c >= lastNumericCursor!!) lastNumericCursor = c
                                            }
                                        }
                                        clearRingOnlyLocked()
                                        ringEvicted = true
                                    }
                                    bumpGenerationAndDisconnectClients()
                                } else if (hasDataOrEvent || hasCursorComment) {
                                    blockBuf.append('\n')
                                    receivedAnyFrame = true
                                    val wireBytes = blockBuf.toString().toByteArray(StandardCharsets.UTF_8)
                                    recordAndBroadcast(effectiveId, curEvent, wireBytes)
                                }
                                if (blockBuf.capacity() > MAX_BLOCK_BUF_CAPACITY) {
                                    blockBuf = StringBuilder(256)
                                } else {
                                    blockBuf.setLength(0)
                                }
                                curId = null
                                curCursorComment = null
                                curEvent = null
                                hasDataOrEvent = false
                                hasCursorComment = false
                                blockOverflowed = false
                            }
                            continue
                        }
                        if (line.startsWith(":")) {
                            receivedAnyFrame = true
                            val cursorMatch = CURSOR_COMMENT_REGEX.matchEntire(line)
                            if (cursorMatch != null) {
                                val cStr = cursorMatch.groupValues[1]
                                if (cStr.toLongOrNull()?.let { it >= 0L } == true) {
                                    curCursorComment = cStr
                                    hasCursorComment = true
                                    if (!blockOverflowed) {
                                        if (blockBuf.length + line.length + 1 <= MAX_IN_FLIGHT_BLOCK_CHARS) {
                                            blockBuf.append(line).append('\n')
                                        } else {
                                            blockOverflowed = true
                                            blockBuf = StringBuilder(256)
                                        }
                                    }
                                }
                            }
                            continue
                        }
                        if (line.startsWith("id:")) {
                            curId = line.substring(3).trim()
                        } else if (line.startsWith("event:")) {
                            curEvent = line.substring(6).trim()
                            hasDataOrEvent = true
                        } else if (line.startsWith("data:")) {
                            hasDataOrEvent = true
                        }
                        if (!blockOverflowed) {
                            if (blockBuf.length + line.length + 1 <= MAX_IN_FLIGHT_BLOCK_CHARS) {
                                blockBuf.append(line).append('\n')
                            } else {
                                blockOverflowed = true
                                blockBuf = StringBuilder(256)
                            }
                        }
                    }
                }
            } catch (_: Exception) {
                // Socket timeout, network switch, or refresh interruption -> reconnect cleanly
            } finally {
                upstreamConnected.set(false)
                upstreamConnecting.set(false)
                initialConnectPending.set(false)
                activeConnection = null
                runCatching { conn?.disconnect() }
                signalConnectWaiters()
            }

            if (!running.get()) break
            reconnectCount.incrementAndGet()
            val baseDelay = if (receivedAnyFrame || (connectedAtMs > 0L && System.currentTimeMillis() - connectedAtMs >= 10_000L)) {
                backoffMs = INITIAL_BACKOFF_MS
                INITIAL_BACKOFF_MS
            } else {
                backoffMs
            }
            waitInterruptibly(jitteredDelay(baseDelay), seqBefore)
            backoffMs = (backoffMs * 2).coerceAtMost(MAX_BACKOFF_MS)
        }
    }

    private fun jitteredDelay(baseMs: Long): Long = (baseMs * (0.5 + Math.random() * 0.5)).toLong()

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
        private const val MAX_BLOCK_BUF_CAPACITY = 64 * 1024
        private const val MAX_IN_FLIGHT_BLOCK_CHARS = 4 * 1024 * 1024
        private const val CONNECT_TIMEOUT_MS = 10_000
        private const val INITIAL_CONNECT_WAIT_MS = 1_500L
        private const val INITIAL_BACKOFF_MS = 1_000L
        private const val MAX_BACKOFF_MS = 15_000L
        private const val UNCONFIGURED_IDLE_MS = 10_000L
        private const val HEARTBEAT_INTERVAL_SEC = 10L
        private val CURSOR_COMMENT_REGEX = Regex("^:\\s*cursor\\s+(\\d+)\\s*$")
        private val HEARTBEAT_COMMENT_BYTES = ": keepalive\n\n".toByteArray(StandardCharsets.UTF_8)

        fun parseRelayQuery(forwardQuery: String): ParsedRelayQuery {
            val trimmed = forwardQuery.trim().trimStart('?')
            if (trimmed.isEmpty()) return ParsedRelayQuery(true, null, null)
            var after: String? = null
            var epoch: String? = null
            for (pair in trimmed.split('&')) {
                if (pair.isEmpty()) continue
                val eq = pair.indexOf('=')
                val rawKey = if (eq >= 0) pair.substring(0, eq) else pair
                val rawVal = if (eq >= 0) pair.substring(eq + 1) else ""
                val key = runCatching { URLDecoder.decode(rawKey, StandardCharsets.UTF_8.name()) }.getOrNull()
                    ?: return ParsedRelayQuery(false, null, null)
                val value = runCatching { URLDecoder.decode(rawVal, StandardCharsets.UTF_8.name()) }.getOrNull()
                    ?: return ParsedRelayQuery(false, null, null)
                when (key) {
                    "after" -> after = value.trim().takeIf { it.isNotEmpty() }
                    "epoch" -> epoch = value.trim().takeIf { it.isNotEmpty() }
                    else -> return ParsedRelayQuery(false, null, null)
                }
            }
            return ParsedRelayQuery(true, after, epoch)
        }
    }
}
