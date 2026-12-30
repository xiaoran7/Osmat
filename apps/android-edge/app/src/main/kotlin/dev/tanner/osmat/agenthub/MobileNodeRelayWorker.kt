package dev.tanner.osmat.agenthub

import android.os.Build
import android.os.SystemClock
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Decoupled heartbeat (30s) + long-poll (`wait_ms=25000`) worker for Android mobile-node relay.
 * Pauses cleanly on `401`/`403` and offline transitions, backs off up to 5 minutes on `404`/`501`,
 * dispatches incoming commands on a bounded worker executor, and uses `wakeSeq` to avoid lost wakeups.
 *
 * Author: Tanner
 */
internal class MobileNodeRelayWorker(
    private val nodeId: String,
    private val configStore: SecureConfigStore,
    private val agentHubClient: AgentHubGatewayClient,
    private val json: Json,
    private val isRemoteControlAllowed: () -> Boolean,
    private val executeCommand: (action: String, params: JsonObject) -> JsonObject,
    private val powerPolicy: MobileNodeRelayPowerPolicy = MobileNodeRelayPowerPolicy(),
    private val createCommandExecutor: () -> ExecutorService = { defaultCommandExecutor() },
    private val monotonicClockMs: () -> Long = { defaultMonotonicClockMs() },
    private val nowNanos: () -> Long = System::nanoTime,
) : AutoCloseable {

    private val stateLock = Any()
    private val relayRunning = AtomicBoolean(false)
    private var authPaused = false
    private var redirectPaused = false
    private var accountSwitchSuspendCount = 0
    private var networkAvailable = true
    private val screenInteractive = AtomicBoolean(true)
    private var resetGeneration = 0L
    private var networkGeneration = 0L
    private val screenGeneration = AtomicLong(0L)
    private val seenCommandIds = LinkedHashSet<String>()
    private val wakeLock = ReentrantLock()
    private val wakeCondition = wakeLock.newCondition()
    private var wakeSeq: Long = 0L

    @Volatile
    private var relayThread: Thread? = null

    @Volatile
    private var activeRelayAbortHook: (() -> Unit)? = null

    private val activeResultAbortHooks = ConcurrentHashMap<Any, () -> Unit>()

    @Volatile
    private var commandExecutor: ExecutorService? = null

    @Volatile
    private var cooldownUntilNanos: Long = 0L

    @Synchronized
    fun start() {
        if (!relayRunning.compareAndSet(false, true)) return
        synchronized(stateLock) {
            authPaused = false
            redirectPaused = false
            accountSwitchSuspendCount = 0
        }
        commandExecutor = createCommandExecutor()
        relayThread = Thread({ runMobileNodeLoop() }, "osmat-mobile-node-relay").apply {
            isDaemon = true
            start()
        }
    }

    @Synchronized
    fun stop() {
        if (!relayRunning.compareAndSet(true, false)) return
        cooldownUntilNanos = 0L
        synchronized(stateLock) {
            resetGeneration += 1L
            seenCommandIds.clear()
        }
        runCatching { activeRelayAbortHook?.invoke() }
        activeRelayAbortHook = null
        abortActiveResultConnections()
        signalWake()
        relayThread?.interrupt()
        relayThread = null
        commandExecutor?.shutdownNow()
        commandExecutor = null
    }

    fun wake() {
        cooldownUntilNanos = 0L
        synchronized(stateLock) {
            authPaused = false
            redirectPaused = false
        }
        signalWake()
    }

    fun suspendForAccountChange() {
        cooldownUntilNanos = 0L
        synchronized(stateLock) {
            resetGeneration += 1L
            seenCommandIds.clear()
            accountSwitchSuspendCount += 1
        }
        runCatching { activeRelayAbortHook?.invoke() }
        abortActiveResultConnections()
        signalWake()
        if (relayRunning.get()) {
            relayThread?.interrupt()
        }
    }

    fun resumeAfterAccountChange() {
        val shouldWake = synchronized(stateLock) {
            resetGeneration += 1L
            seenCommandIds.clear()
            if (accountSwitchSuspendCount > 0) accountSwitchSuspendCount -= 1
            if (accountSwitchSuspendCount == 0) {
                authPaused = false
                redirectPaused = false
                cooldownUntilNanos = 0L
                true
            } else {
                false
            }
        }
        if (shouldWake) {
            signalWake()
        }
    }

    fun resetForAccountChange() {
        cooldownUntilNanos = 0L
        synchronized(stateLock) {
            resetGeneration += 1L
            seenCommandIds.clear()
            authPaused = false
            redirectPaused = false
            accountSwitchSuspendCount = 0
        }
        runCatching { activeRelayAbortHook?.invoke() }
        abortActiveResultConnections()
        signalWake()
        if (relayRunning.get()) {
            relayThread?.interrupt()
        }
    }

    private fun isAccountSwitchSuspended(): Boolean = synchronized(stateLock) { accountSwitchSuspendCount > 0 }

    internal fun accountSwitchSuspendCountForTest(): Int = synchronized(stateLock) { accountSwitchSuspendCount }

    internal fun isAuthPausedForTest(): Boolean = synchronized(stateLock) { authPaused }

    internal fun isRedirectPausedForTest(): Boolean = synchronized(stateLock) { redirectPaused }

    fun currentResetGeneration(): Long = synchronized(stateLock) { resetGeneration }

    private fun currentNetworkGeneration(): Long = synchronized(stateLock) { networkGeneration }

    private fun isNetworkAvailable(): Boolean = synchronized(stateLock) { networkAvailable }

    internal fun pauseAuthIfGenerationCurrent(expectedResetGen: Long): Boolean = synchronized(stateLock) {
        if (accountSwitchSuspendCount > 0 || resetGeneration != expectedResetGen) {
            false
        } else {
            authPaused = true
            true
        }
    }

    internal fun pauseRedirectIfCurrent(expectedResetGen: Long, expectedNetGen: Long): Boolean = synchronized(stateLock) {
        if (
            accountSwitchSuspendCount > 0 ||
            resetGeneration != expectedResetGen ||
            networkGeneration != expectedNetGen ||
            !networkAvailable
        ) {
            false
        } else {
            redirectPaused = true
            true
        }
    }

    private fun isRedirectBlocked(res: AgentHubGatewayClient.GatewayCallResult): Boolean =
        res.status == 502 && isRedirectBlockedResponse(res)

    fun setNetworkAvailable(available: Boolean, networkChanged: Boolean = false) {
        if (!available) cooldownUntilNanos = 0L
        val (abortAndWake, wakeOnly) = synchronized(stateLock) {
            val prev = networkAvailable
            networkAvailable = available
            if (!available || networkChanged) {
                networkGeneration += 1L
                if (available && networkChanged) {
                    redirectPaused = false
                }
                true to false
            } else if (!prev) {
                redirectPaused = false
                false to true
            } else {
                false to false
            }
        }
        if (abortAndWake) {
            runCatching { activeRelayAbortHook?.invoke() }
            signalWake()
        } else if (wakeOnly) {
            signalWake()
        }
    }

    fun setScreenInteractive(interactive: Boolean) {
        val prev = screenInteractive.getAndSet(interactive)
        if (prev == interactive) return
        if (interactive && NativeAgentHubStreamPolicy.isCooldownActive(cooldownUntilNanos, nowNanos())) {
            return
        }
        screenGeneration.incrementAndGet()
        if (powerPolicy.shouldPauseRelay(interactive)) {
            runCatching { activeRelayAbortHook?.invoke() }
        }
        signalWake()
    }

    override fun close() {
        stop()
    }

    private fun currentWakeSeq(): Long = wakeLock.withLock { wakeSeq }

    private fun signalWake() {
        wakeLock.withLock {
            wakeSeq += 1L
            wakeCondition.signalAll()
        }
    }

    private fun runMobileNodeLoop() {
        var errorBackoffMs = powerPolicy.initialErrorBackoffMs
        var unsupportedBackoffMs = INITIAL_UNSUPPORTED_BACKOFF_MS
        var lastHeartbeatAtMs: Long? = null
        var seenGeneration = currentResetGeneration()
        var seenScreenGeneration = screenGeneration.get()
        val deviceName = "${Build.MANUFACTURER ?: "Android"} ${Build.MODEL ?: "Phone"}".trim()
        val encodedNode = encodeSegment(nodeId)

        while (relayRunning.get()) {
            val currentGen = currentResetGeneration()
            if (currentGen != seenGeneration) {
                Thread.interrupted()
                seenGeneration = currentGen
                lastHeartbeatAtMs = null
                errorBackoffMs = powerPolicy.initialErrorBackoffMs
                unsupportedBackoffMs = INITIAL_UNSUPPORTED_BACKOFF_MS
            }
            val currentScreenGen = screenGeneration.get()
            if (currentScreenGen != seenScreenGeneration) {
                seenScreenGeneration = currentScreenGen
                if (screenInteractive.get()) {
                    lastHeartbeatAtMs = null
                    errorBackoffMs = powerPolicy.initialErrorBackoffMs
                }
            }
            val seqBefore = currentWakeSeq()
            val isScreenInteractive = screenInteractive.get()
            val shouldPark = synchronized(stateLock) {
                !networkAvailable || authPaused || redirectPaused || accountSwitchSuspendCount > 0
            }
            if (shouldPark || powerPolicy.shouldPauseRelay(isScreenInteractive)) {
                waitInterruptibly(0L, seqBefore)
                errorBackoffMs = powerPolicy.initialErrorBackoffMs
                continue
            }

            val cfg = configStore.getAgentHubConfig()
            val hasAuth = cfg.baseUrl.isNotBlank() && (cfg.token.isNotBlank() || cfg.cookie.isNotBlank())
            if (!isRemoteControlAllowed() || !hasAuth) {
                lastHeartbeatAtMs = null
                waitInterruptibly(IDLE_DISABLED_WAIT_MS, seqBefore)
                continue
            }

            val now = monotonicClockMs()
            val lastHb = lastHeartbeatAtMs
            if (lastHb == null || (now - lastHb) >= HEARTBEAT_INTERVAL_MS) {
                val hbPayload = buildJsonObject {
                    put("node_id", nodeId)
                    put("device_name", deviceName)
                    put("platform", "android")
                    put("capabilities", buildJsonArray {
                        add(JsonPrimitive("observe"))
                        add(JsonPrimitive("act"))
                        add(JsonPrimitive("launch"))
                        add(JsonPrimitive("termux_exec"))
                        add(JsonPrimitive("media"))
                    })
                }.toString()
                if (
                    isAccountSwitchSuspended() ||
                    currentResetGeneration() != seenGeneration ||
                    powerPolicy.shouldPauseRelay(screenInteractive.get())
                ) {
                    continue
                }
                val (hbGen, hbNetGen) = synchronized(stateLock) { resetGeneration to networkGeneration }
                val hbScreenGen = screenGeneration.get()
                val hbWakeSeq = currentWakeSeq()
                val hbRes = agentHubClient.proxyJson(
                    "POST",
                    "/v3/remote/mobile-nodes/heartbeat",
                    hbPayload,
                    isCancelled = {
                        !relayRunning.get() ||
                            isAccountSwitchSuspended() ||
                            currentResetGeneration() != hbGen ||
                            currentNetworkGeneration() != hbNetGen ||
                            !isNetworkAvailable() ||
                            screenGeneration.get() != hbScreenGen ||
                            powerPolicy.shouldPauseRelay(screenInteractive.get())
                    },
                    onAbortableConnection = { activeRelayAbortHook = it },
                )
                if (isAccountSwitchSuspended() || currentResetGeneration() != hbGen) {
                    Thread.interrupted()
                    lastHeartbeatAtMs = null
                    errorBackoffMs = powerPolicy.initialErrorBackoffMs
                    unsupportedBackoffMs = INITIAL_UNSUPPORTED_BACKOFF_MS
                    continue
                }
                if (currentNetworkGeneration() != hbNetGen || !isNetworkAvailable()) {
                    errorBackoffMs = powerPolicy.initialErrorBackoffMs
                    continue
                }
                if (screenGeneration.get() != hbScreenGen || powerPolicy.shouldPauseRelay(screenInteractive.get())) {
                    continue
                }
                if (hbRes.status == 401 || hbRes.status == 403) {
                    pauseAuthIfGenerationCurrent(hbGen)
                    continue
                }
                if (isRedirectBlocked(hbRes)) {
                    pauseRedirectIfCurrent(hbGen, hbNetGen)
                    continue
                }
                if (hbRes.status == 404 || hbRes.status == 501) {
                    waitInterruptibly(unsupportedBackoffMs, hbWakeSeq)
                    unsupportedBackoffMs = (unsupportedBackoffMs * 2).coerceAtMost(MAX_UNSUPPORTED_BACKOFF_MS)
                    continue
                }
                if (!hbRes.ok) {
                    waitFailureBackoff(hbRes, errorBackoffMs, hbWakeSeq)
                    errorBackoffMs = powerPolicy.nextErrorBackoffMs(errorBackoffMs, screenInteractive.get())
                    continue
                }
                lastHeartbeatAtMs = monotonicClockMs()
                errorBackoffMs = powerPolicy.initialErrorBackoffMs
                unsupportedBackoffMs = INITIAL_UNSUPPORTED_BACKOFF_MS
            }

            if (
                isAccountSwitchSuspended() ||
                currentResetGeneration() != seenGeneration ||
                powerPolicy.shouldPauseRelay(screenInteractive.get())
            ) {
                continue
            }
            val (pollGen, pollNetGen) = synchronized(stateLock) { resetGeneration to networkGeneration }
            val pollScreenGen = screenGeneration.get()
            val pollWakeSeq = currentWakeSeq()
            val pollStart = monotonicClockMs()
            val pollRes = agentHubClient.proxyJson(
                method = "GET",
                pathWithQuery = "/v3/remote/mobile-nodes/$encodedNode/poll?wait_ms=$LONG_POLL_WAIT_MS",
                requestBody = null,
                readTimeoutMs = LONG_POLL_READ_TIMEOUT_MS,
                isCancelled = {
                    !relayRunning.get() ||
                        isAccountSwitchSuspended() ||
                        currentResetGeneration() != pollGen ||
                        currentNetworkGeneration() != pollNetGen ||
                        !isNetworkAvailable() ||
                        screenGeneration.get() != pollScreenGen ||
                        powerPolicy.shouldPauseRelay(screenInteractive.get())
                },
                onAbortableConnection = { activeRelayAbortHook = it },
            )
            if (isAccountSwitchSuspended() || currentResetGeneration() != pollGen) {
                Thread.interrupted()
                lastHeartbeatAtMs = null
                errorBackoffMs = powerPolicy.initialErrorBackoffMs
                unsupportedBackoffMs = INITIAL_UNSUPPORTED_BACKOFF_MS
                continue
            }
            if (currentNetworkGeneration() != pollNetGen || !isNetworkAvailable()) {
                errorBackoffMs = powerPolicy.initialErrorBackoffMs
                continue
            }
            if (!pollRes.ok && (screenGeneration.get() != pollScreenGen || powerPolicy.shouldPauseRelay(screenInteractive.get()))) {
                continue
            }
            if (pollRes.status == 401 || pollRes.status == 403) {
                pauseAuthIfGenerationCurrent(pollGen)
                continue
            }
            if (isRedirectBlocked(pollRes)) {
                pauseRedirectIfCurrent(pollGen, pollNetGen)
                continue
            }
            if (pollRes.status == 404 || pollRes.status == 501) {
                waitInterruptibly(unsupportedBackoffMs, pollWakeSeq)
                unsupportedBackoffMs = (unsupportedBackoffMs * 2).coerceAtMost(MAX_UNSUPPORTED_BACKOFF_MS)
                continue
            }
            if (!pollRes.ok) {
                waitFailureBackoff(pollRes, errorBackoffMs, pollWakeSeq)
                errorBackoffMs = powerPolicy.nextErrorBackoffMs(errorBackoffMs, screenInteractive.get())
                continue
            }

            errorBackoffMs = powerPolicy.initialErrorBackoffMs
            unsupportedBackoffMs = INITIAL_UNSUPPORTED_BACKOFF_MS
            val dispatched = handlePollBody(pollRes.bodyJson, encodedNode, inline = false, expectedGeneration = pollGen)
            if (screenGeneration.get() != pollScreenGen || powerPolicy.shouldPauseRelay(screenInteractive.get())) {
                continue
            }
            if (!dispatched) {
                val elapsed = monotonicClockMs() - pollStart
                if (elapsed < FAST_POLL_FLOOR_MS) {
                    waitInterruptibly(FAST_POLL_SLEEP_MS, pollWakeSeq)
                }
            }
        }
    }

    fun handlePollBody(
        pollBodyJson: String,
        encodedNode: String = encodeSegment(nodeId),
        inline: Boolean = true,
        expectedGeneration: Long = currentResetGeneration(),
    ): Boolean {
        if (isAccountSwitchSuspended() || currentResetGeneration() != expectedGeneration) return false
        val obj = runCatching { json.parseToJsonElement(pollBodyJson).asJsonObjectOrNull() }.getOrNull() ?: return false
        val pending = obj["command"].asJsonObjectOrNull() ?: return false
        val commandId = pending["command_id"].asStringOrNull()?.trim().orEmpty()
        if (commandId.isEmpty()) return false
        if (!tryClaimCommandId(commandId, expectedGeneration)) return false
        val action = pending["action"].asStringOrNull()?.trim().orEmpty()
        val params = pending["params"].asJsonObjectOrNull() ?: buildJsonObject {}

        val requireRunning = !inline || relayRunning.get()
        val task = Runnable {
            if (isResultPostAborted(expectedGeneration, requireRunning)) return@Runnable
            val outcome = if (action.isEmpty()) {
                buildJsonObject {
                    put("ok", false)
                    put("code", "ACTION_REQUIRED")
                    put("message", "Incoming mobile-node command is missing action.")
                }
            } else {
                runCatching { executeCommand(action, params) }.getOrElse { err ->
                    buildJsonObject {
                        put("ok", false)
                        put("code", "COMMAND_EXECUTION_ERROR")
                        put("message", err.message ?: err::class.java.simpleName)
                    }
                }
            }
            if (isResultPostAborted(expectedGeneration, requireRunning)) return@Runnable
            postCommandResult(
                encodedNode = encodedNode,
                commandId = commandId,
                outcome = outcome,
                expectedGeneration = expectedGeneration,
                requireRunning = requireRunning,
            )
        }

        if (inline) {
            task.run()
            return true
        }
        val pool = commandExecutor
        if (pool == null) {
            if (!relayRunning.get() || currentResetGeneration() != expectedGeneration) return false
            task.run()
            return true
        }
        try {
            pool.execute(task)
        } catch (_: RejectedExecutionException) {
            if (pool.isShutdown || !relayRunning.get() || currentResetGeneration() != expectedGeneration) {
                return false
            }
            val busy = buildJsonObject {
                put("ok", false)
                put("code", "COMMAND_QUEUE_FULL")
                put("message", "Mobile node command queue is full; retry later.")
            }
            postCommandResult(
                encodedNode = encodedNode,
                commandId = commandId,
                outcome = busy,
                expectedGeneration = expectedGeneration,
                maxAttempts = 1,
                readTimeoutMs = QUEUE_FULL_RESULT_READ_TIMEOUT_MS,
                requireRunning = requireRunning,
            )
        }
        return true
    }

    private fun tryClaimCommandId(commandId: String, expectedGeneration: Long): Boolean = synchronized(stateLock) {
        if (accountSwitchSuspendCount > 0 || resetGeneration != expectedGeneration) return false
        if (!seenCommandIds.add(commandId)) return false
        while (seenCommandIds.size > MAX_SEEN_COMMAND_IDS) {
            val oldest = seenCommandIds.iterator().next()
            seenCommandIds.remove(oldest)
        }
        true
    }

    private fun isResultPostAborted(expectedGeneration: Long, requireRunning: Boolean): Boolean =
        (requireRunning && !relayRunning.get()) ||
            synchronized(stateLock) { resetGeneration != expectedGeneration || accountSwitchSuspendCount > 0 }

    private fun abortActiveResultConnections() {
        val it = activeResultAbortHooks.entries.iterator()
        while (it.hasNext()) {
            val entry = it.next()
            if (activeResultAbortHooks.remove(entry.key, entry.value)) {
                runCatching { entry.value.invoke() }
            }
        }
    }

    private fun isRedirectBlockedResponse(res: AgentHubGatewayClient.GatewayCallResult): Boolean {
        val obj = runCatching { json.parseToJsonElement(res.bodyJson).asJsonObjectOrNull() }.getOrNull() ?: return false
        return obj["error"].asStringOrNull() == REDIRECT_BLOCKED_CODE ||
            obj["code"].asStringOrNull() == REDIRECT_BLOCKED_CODE
    }

    internal fun isRetryableResultPostResponse(res: AgentHubGatewayClient.GatewayCallResult): Boolean {
        if (res.ok) return false
        if (isRedirectBlockedResponse(res)) return false
        return res.status == 0 || res.status == 408 || res.status == 429 || res.status in 500..599
    }

    private fun postCommandResult(
        encodedNode: String,
        commandId: String,
        outcome: JsonObject,
        expectedGeneration: Long,
        maxAttempts: Int = RESULT_POST_MAX_ATTEMPTS,
        readTimeoutMs: Int? = null,
        requireRunning: Boolean = true,
    ) {
        if (isResultPostAborted(expectedGeneration, requireRunning)) return
        val replyBody = buildJsonObject {
            put("command_id", commandId)
            put("result", outcome)
        }.toString()
        val path = "/v3/remote/mobile-nodes/$encodedNode/result"
        val attempts = maxAttempts.coerceAtLeast(1)
        val isCancelledCheck: () -> Boolean = { isResultPostAborted(expectedGeneration, requireRunning) }

        for (attempt in 0 until attempts) {
            if (isCancelledCheck()) return
            val abortToken = Any()
            val onAbort: ((() -> Unit)?) -> Unit = { hook ->
                if (hook != null) {
                    activeResultAbortHooks[abortToken] = hook
                    if (isCancelledCheck()) {
                        activeResultAbortHooks.remove(abortToken)?.let { runCatching { it.invoke() } }
                    }
                } else {
                    activeResultAbortHooks.remove(abortToken)
                }
            }
            val result = try {
                runCatching {
                    if (readTimeoutMs != null) {
                        agentHubClient.proxyJson(
                            method = "POST",
                            pathWithQuery = path,
                            requestBody = replyBody,
                            readTimeoutMs = readTimeoutMs,
                            isCancelled = isCancelledCheck,
                            onAbortableConnection = onAbort,
                        )
                    } else {
                        agentHubClient.proxyJson(
                            method = "POST",
                            pathWithQuery = path,
                            requestBody = replyBody,
                            isCancelled = isCancelledCheck,
                            onAbortableConnection = onAbort,
                        )
                    }
                }.getOrNull()
            } finally {
                activeResultAbortHooks.remove(abortToken)
            }
            if (result != null && !isRetryableResultPostResponse(result)) return
            if (attempt + 1 >= attempts) return
            if (isCancelledCheck()) return
            val fallbackBackoffMs = RESULT_POST_RETRY_BACKOFF_MS[attempt.coerceAtMost(RESULT_POST_RETRY_BACKOFF_MS.lastIndex)]
            val delayMs = if (result != null) computeFailureDelayMs(result, fallbackBackoffMs) else fallbackBackoffMs
            if (!AgentHubHttpCancelSupport.sleepWithCancel(delayMs, isCancelledCheck)) return
        }
    }

    private fun waitFailureBackoff(
        res: AgentHubGatewayClient.GatewayCallResult,
        errorBackoffMs: Long,
        preRequestWakeSeq: Long,
    ) {
        if (res.status != 429 && currentWakeSeq() != preRequestWakeSeq) return
        val trackCooldown = res.status == 429 || res.status == 503
        NativeAgentHubStreamPolicy.waitBackoffOrCooldown(
            delayMs = computeFailureDelayMs(res, errorBackoffMs),
            trackCooldown = trackCooldown,
            nowNanos = nowNanos,
            setCooldownDeadline = { cooldownUntilNanos = it },
            getCooldownDeadline = { cooldownUntilNanos },
            shouldContinue = { relayRunning.get() && isNetworkAvailable() && !isAccountSwitchSuspended() },
            awaitMs = { ms -> waitInterruptibly(ms, if (trackCooldown) currentWakeSeq() else preRequestWakeSeq) },
        )
    }

    internal fun computeFailureDelayMs(
        res: AgentHubGatewayClient.GatewayCallResult,
        fallbackBackoffMs: Long,
    ): Long {
        if (res.status == 429 || res.status == 503) {
            NativeAgentHubStreamPolicy.parseRetryAfterMs(
                retryAfterHeader = res.retryAfter,
                minMs = NativeAgentHubStreamPolicy.MIN_RETRY_AFTER_MS,
                maxMs = NativeAgentHubStreamPolicy.MAX_RETRY_AFTER_MS,
            )?.let { return it }
        }
        return fallbackBackoffMs
    }

    private fun waitInterruptibly(delayMs: Long, expectedWakeSeq: Long) {
        wakeLock.withLock {
            if (!relayRunning.get() || wakeSeq != expectedWakeSeq) return
            if (delayMs <= 0L) {
                runCatching { wakeCondition.await() }
            } else {
                runCatching { wakeCondition.await(delayMs.coerceAtLeast(100L), TimeUnit.MILLISECONDS) }
            }
        }
    }

    companion object {
        private const val HEARTBEAT_INTERVAL_MS = 30_000L
        private const val LONG_POLL_WAIT_MS = 25_000
        private const val LONG_POLL_READ_TIMEOUT_MS = 35_000
        private const val IDLE_DISABLED_WAIT_MS = 15_000L
        private const val INITIAL_UNSUPPORTED_BACKOFF_MS = 30_000L
        private const val MAX_UNSUPPORTED_BACKOFF_MS = 300_000L
        private const val FAST_POLL_FLOOR_MS = 1_000L
        private const val FAST_POLL_SLEEP_MS = 2_000L
        private const val MAX_SEEN_COMMAND_IDS = 128
        private const val REDIRECT_BLOCKED_CODE = "AGENTHUB_REDIRECT_BLOCKED"
        private const val RESULT_POST_MAX_ATTEMPTS = 3
        private val RESULT_POST_RETRY_BACKOFF_MS = longArrayOf(250L, 750L)
        private const val QUEUE_FULL_RESULT_READ_TIMEOUT_MS = 3_000

        private fun defaultMonotonicClockMs(): Long {
            val elapsed = SystemClock.elapsedRealtime()
            return if (elapsed > 0L) elapsed else TimeUnit.NANOSECONDS.toMillis(System.nanoTime())
        }

        private fun defaultCommandExecutor(): ExecutorService = ThreadPoolExecutor(
            1,
            2,
            30L,
            TimeUnit.SECONDS,
            ArrayBlockingQueue(16),
            { r -> Thread(r, "osmat-mobile-cmd").apply { isDaemon = true } },
        ).apply { allowCoreThreadTimeOut(true) }

        internal fun encodeSegment(raw: String): String =
            URLEncoder.encode(raw, StandardCharsets.UTF_8.name()).replace("+", "%20")
    }
}
