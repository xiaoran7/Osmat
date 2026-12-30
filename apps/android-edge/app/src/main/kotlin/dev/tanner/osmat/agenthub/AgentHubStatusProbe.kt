package dev.tanner.osmat.agenthub

import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.keepalive.arrOrNull
import dev.tanner.osmat.keepalive.parseObjectOrNull
import dev.tanner.osmat.keepalive.strOrNull
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.net.SocketTimeoutException
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Bounded single-attempt AgentHub Gateway status probe and response normalizer
 * aligned with Node server `GET /v1/agenthub/status` (`routes-agenthub-v3.ts`).
 *
 * Author: Tanner
 */
internal object AgentHubStatusProbe {
    const val STATUS_PROBE_TIMEOUT_MS = 2_500
    internal const val MAX_CONCURRENT_PROBES = 4
    private const val MAX_QUEUED_PROBES = 8
    private const val STATUS_PROBE_PATH = "/v3/remote/sessions"
    private val ERROR_CODE_REGEX = Regex("^\\w{1,64}$")

    private val workerSeq = AtomicInteger(0)
    private val abortWorkerSeq = AtomicInteger(0)

    private fun daemonThreadFactory(prefix: String, seq: AtomicInteger): ThreadFactory = ThreadFactory { runnable ->
        Thread(runnable, "$prefix-${seq.incrementAndGet()}").apply { isDaemon = true }
    }

    private val probeExecutor = ThreadPoolExecutor(
        MAX_CONCURRENT_PROBES,
        MAX_CONCURRENT_PROBES,
        30L,
        TimeUnit.SECONDS,
        ArrayBlockingQueue(MAX_QUEUED_PROBES),
        daemonThreadFactory("osmat-status-probe", workerSeq),
    ).apply {
        allowCoreThreadTimeOut(true)
    }

    private val abortExecutor = ThreadPoolExecutor(
        1,
        2,
        15L,
        TimeUnit.SECONDS,
        ArrayBlockingQueue(16),
        daemonThreadFactory("osmat-status-abort", abortWorkerSeq),
        ThreadPoolExecutor.CallerRunsPolicy(),
    ).apply {
        allowCoreThreadTimeOut(true)
    }

    data class StatusProbeResult(
        val body: JsonObject,
        val retryAfter: String? = null,
    )

    fun probe(
        configStore: SecureConfigStore,
        json: Json,
        nowEpochMs: Long = System.currentTimeMillis(),
        totalTimeoutMs: Long = STATUS_PROBE_TIMEOUT_MS.toLong(),
        accountGenerationProvider: (() -> Long)? = null,
        executeProbe: (
            path: String,
            readTimeoutMs: Int,
            isCancelled: () -> Boolean,
            onAbortableConnection: (((() -> Unit)?) -> Unit),
        ) -> AgentHubGatewayClient.GatewayCallResult,
    ): StatusProbeResult {
        val startGen = accountGenerationProvider?.invoke()
        val cfg = configStore.getAgentHubConfig()
        if (cfg.baseUrl.isBlank()) {
            return unconfiguredResult()
        }

        val effectiveTotalTimeoutMs = totalTimeoutMs.coerceAtLeast(1L)
        val effectiveSocketTimeoutMs = minOf(STATUS_PROBE_TIMEOUT_MS.toLong(), effectiveTotalTimeoutMs)
            .coerceAtLeast(1_000L)
            .toInt()
        val timedOut = AtomicBoolean(false)
        val abortRef = AtomicReference<(() -> Unit)?>(null)
        val triggerAbort: (() -> Unit) -> Unit = { hook ->
            abortExecutor.execute { runCatching { hook.invoke() } }
        }
        val onAbortable: ((() -> Unit)?) -> Unit = { hook ->
            abortRef.set(hook)
            if (hook != null && timedOut.get()) {
                abortRef.compareAndSet(hook, null)
                triggerAbort(hook)
            }
        }

        val future = try {
            probeExecutor.submit(
                Callable {
                    executeProbe(STATUS_PROBE_PATH, effectiveSocketTimeoutMs, { timedOut.get() }, onAbortable)
                },
            )
        } catch (_: RejectedExecutionException) {
            return normalize(cfg = cfg, probe = busyCallResult(), json = json, nowEpochMs = nowEpochMs)
        }
        val probe = try {
            future.get(effectiveTotalTimeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            timedOut.set(true)
            abortRef.getAndSet(null)?.let(triggerAbort)
            future.cancel(true)
            timeoutCallResult(cfg.baseUrl, effectiveTotalTimeoutMs)
        } catch (e: InterruptedException) {
            timedOut.set(true)
            abortRef.getAndSet(null)?.let(triggerAbort)
            future.cancel(true)
            Thread.currentThread().interrupt()
            timeoutCallResult(cfg.baseUrl, effectiveTotalTimeoutMs)
        } catch (e: ExecutionException) {
            val cause = e.cause
            if (cause is Error) throw cause
            timeoutCallResult(cfg.baseUrl, effectiveTotalTimeoutMs)
        } finally {
            abortRef.set(null)
        }
        val endGen = accountGenerationProvider?.invoke()
        val latestCfg = configStore.getAgentHubConfig()
        if ((startGen != null && endGen != startGen) || cfg != latestCfg) {
            return staleAccountResult(latestCfg)
        }
        return normalize(
            cfg = cfg,
            probe = probe,
            json = json,
            nowEpochMs = nowEpochMs,
        )
    }

    private fun unconfiguredResult(): StatusProbeResult = StatusProbeResult(
        body = buildJsonObject {
            put("ok", true)
            put("configured", false)
            put("connected", false)
            put("baseUrl", "")
            put("hasAuth", false)
            put("code", "AGENTHUB_NOT_CONFIGURED")
        },
    )

    private fun staleAccountResult(latestCfg: SecureConfigStore.AgentHubGatewayConfig): StatusProbeResult {
        if (latestCfg.baseUrl.isBlank()) return unconfiguredResult()
        return StatusProbeResult(
            body = buildJsonObject {
                put("ok", true)
                put("configured", true)
                put("connected", false)
                put("baseUrl", HttpOriginGuard.stripEmbeddedUrlCredentials(latestCfg.baseUrl))
                put("hasAuth", latestCfg.token.isNotBlank() || latestCfg.cookie.isNotBlank())
                put("statusCode", 499)
                put("code", "CLIENT_ABORTED")
                put("message", "AgentHub account or configuration changed during status probe.")
                put("runnersCount", 0)
                put("sessionsCount", 0)
            },
        )
    }

    private fun busyCallResult(): AgentHubGatewayClient.GatewayCallResult = AgentHubGatewayClient.GatewayCallResult(
        ok = false,
        status = 503,
        bodyJson = """{"ok":false,"error":"STATUS_PROBE_BUSY","code":"STATUS_PROBE_BUSY","message":"Too many concurrent AgentHub status probes."}""",
    )

    private fun timeoutCallResult(baseUrl: String, deadlineMs: Long): AgentHubGatewayClient.GatewayCallResult {
        val safeBaseUrl = HttpOriginGuard.stripEmbeddedUrlCredentials(baseUrl)
        val targetUrl = "${safeBaseUrl.trimEnd('/')}$STATUS_PROBE_PATH"
        val (causeCode, msg) = LoopbackHttpSupport.classifyNetworkFailure(
            SocketTimeoutException("AgentHub status probe exceeded ${deadlineMs}ms deadline"),
            targetUrl,
            "AgentHub 网关",
        )
        return AgentHubGatewayClient.GatewayCallResult(
            ok = false,
            status = 502,
            bodyJson = buildJsonObject {
                put("ok", false)
                put("error", "AGENTHUB_UNREACHABLE")
                put("causeCode", causeCode)
                put("message", msg)
            }.toString(),
        )
    }

    internal fun normalize(
        cfg: SecureConfigStore.AgentHubGatewayConfig,
        probe: AgentHubGatewayClient.GatewayCallResult,
        json: Json,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): StatusProbeResult {
        val parsed = json.parseObjectOrNull(probe.bodyJson)
        val safeRetryAfter = if (!probe.ok) RetryAfterHeaderCodec.sanitize(probe.retryAfter) else null
        val retryAfterMs = if (safeRetryAfter != null) {
            NativeAgentHubStreamPolicy.parseRetryAfterMs(
                retryAfterHeader = safeRetryAfter,
                minMs = 0L,
                maxMs = NativeAgentHubStreamPolicy.MAX_BACKGROUND_RETRY_AFTER_MS,
                nowEpochMs = nowEpochMs,
            )
        } else {
            null
        }
        val code = if (!probe.ok) extractErrorCode(parsed, probe.status) else null
        val causeCode = if (!probe.ok) parsed?.get("causeCode").strOrNull()?.trim()?.takeIf { it.isNotEmpty() } else null
        val message = if (!probe.ok) parsed?.get("message").strOrNull()?.trim()?.takeIf { it.isNotEmpty() } else null
        val runnersCount = parsed?.get("runners").arrOrNull()?.size ?: 0
        val sessionsCount = parsed?.get("sessions").arrOrNull()?.size ?: 0

        val body = buildJsonObject {
            put("ok", true)
            put("configured", true)
            put("connected", probe.ok)
            put("baseUrl", HttpOriginGuard.stripEmbeddedUrlCredentials(cfg.baseUrl))
            put("hasAuth", cfg.token.isNotBlank() || cfg.cookie.isNotBlank())
            put("statusCode", probe.status)
            if (code != null) put("code", code)
            if (retryAfterMs != null) put("retryAfterMs", retryAfterMs)
            if (causeCode != null) put("causeCode", causeCode)
            if (message != null) put("message", message)
            put("runnersCount", runnersCount)
            put("sessionsCount", sessionsCount)
        }
        return StatusProbeResult(body = body, retryAfter = safeRetryAfter)
    }

    private fun extractErrorCode(parsed: JsonObject?, status: Int): String? {
        val raw = parsed?.get("code").strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
            ?: parsed?.get("error").strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
        if (raw != null && ERROR_CODE_REGEX.matches(raw)) return raw
        return if (status > 0) "HTTP_$status" else null
    }
}
