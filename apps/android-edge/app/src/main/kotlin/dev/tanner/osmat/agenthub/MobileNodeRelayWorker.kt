package dev.tanner.osmat.agenthub

import android.os.Build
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
import java.util.concurrent.ExecutorService
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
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
) : AutoCloseable {

    private val relayRunning = AtomicBoolean(false)
    private val authPaused = AtomicBoolean(false)
    private val accountSwitchSuspendCount = AtomicInteger(0)
    private val networkAvailable = AtomicBoolean(true)
    private val screenInteractive = AtomicBoolean(true)
    private val resetGeneration = AtomicLong(0L)
    private val networkGeneration = AtomicLong(0L)
    private val screenGeneration = AtomicLong(0L)
    private val seenCommandIds = LinkedHashSet<String>()
    private val wakeLock = ReentrantLock()
    private val wakeCondition = wakeLock.newCondition()
    private var wakeSeq: Long = 0L

    @Volatile
    private var relayThread: Thread? = null

    @Volatile
    private var activeRelayAbortHook: (() -> Unit)? = null

    @Volatile
    private var commandExecutor: ExecutorService? = null

    @Synchronized
    fun start() {
        if (!relayRunning.compareAndSet(false, true)) return
        authPaused.set(false)
        accountSwitchSuspendCount.set(0)
        commandExecutor = ThreadPoolExecutor(
            1,
            2,
            30L,
            TimeUnit.SECONDS,
            ArrayBlockingQueue(16),
            { r -> Thread(r, "osmat-mobile-cmd").apply { isDaemon = true } },
        ).apply { allowCoreThreadTimeOut(true) }
        relayThread = Thread({ runMobileNodeLoop() }, "osmat-mobile-node-relay").apply {
            isDaemon = true
            start()
        }
    }

    @Synchronized
    fun stop() {
        if (!relayRunning.compareAndSet(true, false)) return
        runCatching { activeRelayAbortHook?.invoke() }
        activeRelayAbortHook = null
        signalWake()
        relayThread?.interrupt()
        relayThread = null
        commandExecutor?.shutdownNow()
        commandExecutor = null
    }

    fun wake() {
        authPaused.set(false)
        signalWake()
    }

    fun suspendForAccountChange() {
        synchronized(seenCommandIds) {
            resetGeneration.incrementAndGet()
            seenCommandIds.clear()
        }
        accountSwitchSuspendCount.incrementAndGet()
        runCatching { activeRelayAbortHook?.invoke() }
        signalWake()
        if (relayRunning.get()) {
            relayThread?.interrupt()
        }
    }

    fun resumeAfterAccountChange() {
        synchronized(seenCommandIds) {
            resetGeneration.incrementAndGet()
            seenCommandIds.clear()
        }
        val remaining = accountSwitchSuspendCount.updateAndGet { current ->
            if (current > 0) current - 1 else 0
        }
        if (remaining == 0) {
            authPaused.set(false)
            signalWake()
        }
    }

    fun resetForAccountChange() {
        synchronized(seenCommandIds) {
            resetGeneration.incrementAndGet()
            seenCommandIds.clear()
        }
        authPaused.set(false)
        accountSwitchSuspendCount.set(0)
        runCatching { activeRelayAbortHook?.invoke() }
        signalWake()
        if (relayRunning.get()) {
            relayThread?.interrupt()
        }
    }

    private fun isAccountSwitchSuspended(): Boolean = accountSwitchSuspendCount.get() > 0

    internal fun accountSwitchSuspendCountForTest(): Int = accountSwitchSuspendCount.get()

    fun currentResetGeneration(): Long = resetGeneration.get()

    fun setNetworkAvailable(available: Boolean, networkChanged: Boolean = false) {
        val prev = networkAvailable.getAndSet(available)
        if (!available || networkChanged) {
            networkGeneration.incrementAndGet()
            runCatching { activeRelayAbortHook?.invoke() }
            signalWake()
        } else if (!prev) {
            signalWake()
        }
    }

    fun setScreenInteractive(interactive: Boolean) {
        val prev = screenInteractive.getAndSet(interactive)
        if (prev == interactive) return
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
        var lastHeartbeatAtMs = 0L
        var seenGeneration = resetGeneration.get()
        var seenScreenGeneration = screenGeneration.get()
        val deviceName = "${Build.MANUFACTURER ?: "Android"} ${Build.MODEL ?: "Phone"}".trim()
        val encodedNode = encodeSegment(nodeId)

        while (relayRunning.get()) {
            val currentGen = resetGeneration.get()
            if (currentGen != seenGeneration) {
                Thread.interrupted()
                seenGeneration = currentGen
                lastHeartbeatAtMs = 0L
                errorBackoffMs = powerPolicy.initialErrorBackoffMs
                unsupportedBackoffMs = INITIAL_UNSUPPORTED_BACKOFF_MS
            }
            val currentScreenGen = screenGeneration.get()
            if (currentScreenGen != seenScreenGeneration) {
                seenScreenGeneration = currentScreenGen
                if (screenInteractive.get()) {
                    lastHeartbeatAtMs = 0L
                    errorBackoffMs = powerPolicy.initialErrorBackoffMs
                }
            }
            val seqBefore = currentWakeSeq()
            val isScreenInteractive = screenInteractive.get()
            if (
                !networkAvailable.get() ||
                authPaused.get() ||
                isAccountSwitchSuspended() ||
                powerPolicy.shouldPauseRelay(isScreenInteractive)
            ) {
                waitInterruptibly(0L, seqBefore)
                errorBackoffMs = powerPolicy.initialErrorBackoffMs
                continue
            }

            val cfg = configStore.getAgentHubConfig()
            val hasAuth = cfg.baseUrl.isNotBlank() && (cfg.token.isNotBlank() || cfg.cookie.isNotBlank())
            if (!isRemoteControlAllowed() || !hasAuth) {
                lastHeartbeatAtMs = 0L
                waitInterruptibly(IDLE_DISABLED_WAIT_MS, seqBefore)
                continue
            }

            val now = System.currentTimeMillis()
            if (lastHeartbeatAtMs == 0L || (now - lastHeartbeatAtMs) >= HEARTBEAT_INTERVAL_MS) {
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
                    resetGeneration.get() != seenGeneration ||
                    powerPolicy.shouldPauseRelay(screenInteractive.get())
                ) {
                    continue
                }
                val hbGen = resetGeneration.get()
                val hbNetGen = networkGeneration.get()
                val hbScreenGen = screenGeneration.get()
                val hbRes = agentHubClient.proxyJson(
                    "POST",
                    "/v3/remote/mobile-nodes/heartbeat",
                    hbPayload,
                    isCancelled = {
                        !relayRunning.get() ||
                            isAccountSwitchSuspended() ||
                            resetGeneration.get() != hbGen ||
                            networkGeneration.get() != hbNetGen ||
                            !networkAvailable.get() ||
                            screenGeneration.get() != hbScreenGen ||
                            powerPolicy.shouldPauseRelay(screenInteractive.get())
                    },
                    onAbortableConnection = { activeRelayAbortHook = it },
                )
                if (isAccountSwitchSuspended() || resetGeneration.get() != hbGen) {
                    Thread.interrupted()
                    lastHeartbeatAtMs = 0L
                    errorBackoffMs = powerPolicy.initialErrorBackoffMs
                    unsupportedBackoffMs = INITIAL_UNSUPPORTED_BACKOFF_MS
                    continue
                }
                if (networkGeneration.get() != hbNetGen || !networkAvailable.get()) {
                    errorBackoffMs = powerPolicy.initialErrorBackoffMs
                    continue
                }
                if (screenGeneration.get() != hbScreenGen || powerPolicy.shouldPauseRelay(screenInteractive.get())) {
                    continue
                }
                if (hbRes.status == 401 || hbRes.status == 403) {
                    authPaused.set(true)
                    continue
                }
                if (hbRes.status == 404 || hbRes.status == 501) {
                    waitInterruptibly(unsupportedBackoffMs, seqBefore)
                    unsupportedBackoffMs = (unsupportedBackoffMs * 2).coerceAtMost(MAX_UNSUPPORTED_BACKOFF_MS)
                    continue
                }
                if (!hbRes.ok) {
                    waitInterruptibly(computeFailureDelayMs(hbRes, errorBackoffMs), seqBefore)
                    errorBackoffMs = powerPolicy.nextErrorBackoffMs(errorBackoffMs, screenInteractive.get())
                    continue
                }
                lastHeartbeatAtMs = System.currentTimeMillis()
                errorBackoffMs = powerPolicy.initialErrorBackoffMs
                unsupportedBackoffMs = INITIAL_UNSUPPORTED_BACKOFF_MS
            }

            if (
                isAccountSwitchSuspended() ||
                resetGeneration.get() != seenGeneration ||
                powerPolicy.shouldPauseRelay(screenInteractive.get())
            ) {
                continue
            }
            val pollGen = resetGeneration.get()
            val pollNetGen = networkGeneration.get()
            val pollScreenGen = screenGeneration.get()
            val pollStart = System.currentTimeMillis()
            val pollRes = agentHubClient.proxyJson(
                method = "GET",
                pathWithQuery = "/v3/remote/mobile-nodes/$encodedNode/poll?wait_ms=$LONG_POLL_WAIT_MS",
                requestBody = null,
                readTimeoutMs = LONG_POLL_READ_TIMEOUT_MS,
                isCancelled = {
                    !relayRunning.get() ||
                        isAccountSwitchSuspended() ||
                        resetGeneration.get() != pollGen ||
                        networkGeneration.get() != pollNetGen ||
                        !networkAvailable.get() ||
                        screenGeneration.get() != pollScreenGen ||
                        powerPolicy.shouldPauseRelay(screenInteractive.get())
                },
                onAbortableConnection = { activeRelayAbortHook = it },
            )
            if (isAccountSwitchSuspended() || resetGeneration.get() != pollGen) {
                Thread.interrupted()
                lastHeartbeatAtMs = 0L
                errorBackoffMs = powerPolicy.initialErrorBackoffMs
                unsupportedBackoffMs = INITIAL_UNSUPPORTED_BACKOFF_MS
                continue
            }
            if (networkGeneration.get() != pollNetGen || !networkAvailable.get()) {
                errorBackoffMs = powerPolicy.initialErrorBackoffMs
                continue
            }
            if (!pollRes.ok && (screenGeneration.get() != pollScreenGen || powerPolicy.shouldPauseRelay(screenInteractive.get()))) {
                continue
            }
            if (pollRes.status == 401 || pollRes.status == 403) {
                authPaused.set(true)
                continue
            }
            if (pollRes.status == 404 || pollRes.status == 501) {
                waitInterruptibly(unsupportedBackoffMs, seqBefore)
                unsupportedBackoffMs = (unsupportedBackoffMs * 2).coerceAtMost(MAX_UNSUPPORTED_BACKOFF_MS)
                continue
            }
            if (!pollRes.ok) {
                waitInterruptibly(computeFailureDelayMs(pollRes, errorBackoffMs), seqBefore)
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
                val elapsed = System.currentTimeMillis() - pollStart
                if (elapsed < FAST_POLL_FLOOR_MS) {
                    waitInterruptibly(FAST_POLL_SLEEP_MS, seqBefore)
                }
            }
        }
    }

    fun handlePollBody(
        pollBodyJson: String,
        encodedNode: String = encodeSegment(nodeId),
        inline: Boolean = true,
        expectedGeneration: Long = resetGeneration.get(),
    ): Boolean {
        if (isAccountSwitchSuspended() || resetGeneration.get() != expectedGeneration) return false
        val obj = runCatching { json.parseToJsonElement(pollBodyJson).asJsonObjectOrNull() }.getOrNull() ?: return false
        val pending = obj["command"].asJsonObjectOrNull() ?: return false
        val commandId = pending["command_id"].asStringOrNull()?.trim().orEmpty()
        if (commandId.isEmpty()) return false
        if (!tryClaimCommandId(commandId, expectedGeneration)) return false
        val action = pending["action"].asStringOrNull()?.trim().orEmpty()
        val params = pending["params"].asJsonObjectOrNull() ?: buildJsonObject {}

        val task = Runnable {
            if (resetGeneration.get() != expectedGeneration) return@Runnable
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
            if (resetGeneration.get() != expectedGeneration) return@Runnable
            postCommandResult(encodedNode, commandId, outcome, expectedGeneration)
        }

        if (inline) {
            task.run()
            return true
        }
        val pool = commandExecutor
        if (pool == null) {
            task.run()
            return true
        }
        try {
            pool.execute(task)
        } catch (_: RejectedExecutionException) {
            val busy = buildJsonObject {
                put("ok", false)
                put("code", "COMMAND_QUEUE_FULL")
                put("message", "Mobile node command queue is full; retry later.")
            }
            postCommandResult(encodedNode, commandId, busy, expectedGeneration)
        }
        return true
    }

    private fun tryClaimCommandId(commandId: String, expectedGeneration: Long): Boolean = synchronized(seenCommandIds) {
        if (resetGeneration.get() != expectedGeneration) return false
        if (!seenCommandIds.add(commandId)) return false
        while (seenCommandIds.size > MAX_SEEN_COMMAND_IDS) {
            val oldest = seenCommandIds.iterator().next()
            seenCommandIds.remove(oldest)
        }
        true
    }

    private fun postCommandResult(
        encodedNode: String,
        commandId: String,
        outcome: JsonObject,
        expectedGeneration: Long,
    ) {
        if (resetGeneration.get() != expectedGeneration) return
        val replyBody = buildJsonObject {
            put("command_id", commandId)
            put("result", outcome)
        }.toString()
        runCatching {
            agentHubClient.proxyJson(
                "POST",
                "/v3/remote/mobile-nodes/$encodedNode/result",
                replyBody,
                isCancelled = { resetGeneration.get() != expectedGeneration },
            )
        }
    }

    private fun computeFailureDelayMs(
        res: AgentHubGatewayClient.GatewayCallResult,
        fallbackBackoffMs: Long,
    ): Long {
        if (res.status == 429 || res.status == 503) {
            NativeAgentHubStreamPolicy.parseRetryAfterMs(
                retryAfterHeader = res.retryAfter,
                minMs = NativeAgentHubStreamPolicy.MIN_RETRY_AFTER_MS,
                maxMs = NativeAgentHubStreamPolicy.MAX_BACKGROUND_RETRY_AFTER_MS,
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

        internal fun encodeSegment(raw: String): String =
            URLEncoder.encode(raw, StandardCharsets.UTF_8.name()).replace("+", "%20")
    }
}
