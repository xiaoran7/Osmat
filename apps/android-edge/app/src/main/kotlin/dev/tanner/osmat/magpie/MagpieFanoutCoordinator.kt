package dev.tanner.osmat.magpie

import android.os.SystemClock
import java.util.concurrent.Callable
import java.util.concurrent.CancellationException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.Future
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Cohesive bounded fanout coordinator for Android [MagpieCloudGatewayClient].
 *
 * Replaces the fixed 10-thread `fanoutPool` so overlapping 10-call dashboard refreshes and
 * 4-call `/probe` requests never starve each other, uses monotonic deadlines, and tracks active
 * tasks + abortable sockets so `forceRefresh` cancels same-key superseded fanouts and `clear()`
 * cancels all active fanouts on whole-config invalidation.
 *
 * Author: Tanner
 */
internal class MagpieFanoutCoordinator(
    poolSize: Int = DEFAULT_POOL_SIZE,
) {
    class DashboardCache(
        private val ttlMs: Long,
        private val maxEntries: Int,
        private val coalescedWaitTimeoutMs: Long,
        private val monotonicClockMs: () -> Long = { defaultMonotonicClockMs() },
    ) {
        private data class CachedEntry(val atMs: Long, val result: MagpieCloudGatewayClient.GatewayCallResult)
        private data class InFlightEntry(
            val future: CompletableFuture<MagpieCloudGatewayClient.GatewayCallResult>,
            val handle: FanoutHandle,
            var superseded: Boolean = false,
        )

        private val lock = Any()
        private val cache = LinkedHashMap<String, CachedEntry>(16, 0.75f, true)
        private val inFlight = HashMap<String, InFlightEntry>()

        fun clear() {
            val toCancel = synchronized(lock) {
                cache.clear()
                inFlight.values.toList().also { inFlight.clear() }
            }
            toCancel.forEach {
                it.handle.cancel()
                it.future.cancel(false)
            }
        }

        fun getOrFetch(
            cacheKey: String,
            forceRefresh: Boolean,
            fetch: (FanoutHandle) -> Pair<MagpieCloudGatewayClient.GatewayCallResult, Boolean>,
        ): MagpieCloudGatewayClient.GatewayCallResult {
            var existingFuture: CompletableFuture<MagpieCloudGatewayClient.GatewayCallResult>? = null
            var ownedEntry: InFlightEntry? = null
            var supersededEntry: InFlightEntry? = null
            synchronized(lock) {
                if (forceRefresh) {
                    cache.remove(cacheKey)
                    supersededEntry = inFlight.remove(cacheKey)?.also { it.superseded = true }
                } else {
                    val now = monotonicClockMs()
                    val hit = cache[cacheKey]
                    if (hit != null && now - hit.atMs < ttlMs) return hit.result
                    if (hit != null) cache.remove(cacheKey)
                    val pending = inFlight[cacheKey]
                    if (pending != null) existingFuture = pending.future
                }
                if (existingFuture == null) {
                    val created = CompletableFuture<MagpieCloudGatewayClient.GatewayCallResult>()
                    val entry = InFlightEntry(created, FanoutHandle())
                    inFlight[cacheKey] = entry
                    ownedEntry = entry
                    supersededEntry?.let { prev ->
                        created.whenComplete { res, err ->
                            if (err != null) prev.future.completeExceptionally(err)
                            else prev.future.complete(res)
                        }
                    }
                }
            }
            supersededEntry?.handle?.cancel()
            existingFuture?.let { pending ->
                return try {
                    pending.get(coalescedWaitTimeoutMs.coerceAtLeast(1L), TimeUnit.MILLISECONDS)
                } catch (_: TimeoutException) {
                    MagpieCloudGatewayClient.GatewayCallResult(
                        ok = false,
                        status = 504,
                        bodyJson = """{"ok":false,"error":"MAGPIE_DASHBOARD_TIMEOUT","code":"TIMEOUT","message":"Dashboard request timed out waiting for in-flight refresh."}""",
                        errorCode = "TIMEOUT",
                    )
                } catch (_: CancellationException) {
                    abortedResult()
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    abortedResult()
                } catch (e: ExecutionException) {
                    if (e.cause is CancellationException) {
                        abortedResult()
                    } else {
                        MagpieCloudGatewayClient.GatewayCallResult(
                            ok = false,
                            status = 502,
                            bodyJson = """{"ok":false,"error":"MAGPIE_DASHBOARD_FAILED","code":"MAGPIE_DASHBOARD_FAILED","message":"In-flight dashboard refresh failed."}""",
                            errorCode = "MAGPIE_DASHBOARD_FAILED",
                        )
                    }
                }
            }
            val entry = ownedEntry!!
            val future = entry.future
            val handle = entry.handle
            return try {
                val (result, anyOk) = fetch(handle)
                val shouldCompleteFuture = synchronized(lock) {
                    val isCurrentOwner = inFlight[cacheKey] === entry
                    if (isCurrentOwner) {
                        inFlight.remove(cacheKey)
                        if (anyOk && !handle.isCancelled()) {
                            cache[cacheKey] = CachedEntry(monotonicClockMs(), result)
                            if (cache.size > maxEntries) {
                                cache.keys.firstOrNull()?.let { cache.remove(it) }
                            }
                        }
                    }
                    !entry.superseded
                }
                if (shouldCompleteFuture) {
                    future.complete(result)
                }
                result
            } catch (t: Throwable) {
                val shouldCompleteFuture = synchronized(lock) {
                    if (inFlight[cacheKey] === entry) inFlight.remove(cacheKey)
                    !entry.superseded
                }
                if (shouldCompleteFuture) {
                    future.completeExceptionally(t)
                }
                throw t
            }
        }
    }
    class FanoutHandle {
        private val cancelled = AtomicBoolean(false)
        private val futures = ConcurrentHashMap.newKeySet<Future<*>>()
        private val abortHooks = ConcurrentHashMap.newKeySet<() -> Unit>()

        fun isCancelled(): Boolean = cancelled.get()

        internal fun trackFuture(future: Future<*>) {
            futures.add(future)
            if (cancelled.get()) future.cancel(true)
        }

        /**
         * Returns a per-call `onAbortableConnection` callback that safely registers and clears
         * that individual call's socket disconnect hook without clobbering sibling fanout calls.
         */
        fun newCallAbortHookRegistrar(): (((() -> Unit)?) -> Unit) {
            val activeHook = AtomicReference<(() -> Unit)?>(null)
            return { nextHook ->
                val prev = activeHook.getAndSet(nextHook)
                if (prev != null) abortHooks.remove(prev)
                if (nextHook != null) {
                    abortHooks.add(nextHook)
                    if (cancelled.get()) {
                        abortHooks.remove(nextHook)
                        runCatching { nextHook.invoke() }
                    }
                }
            }
        }

        fun cancel() {
            if (!cancelled.compareAndSet(false, true)) return
            val hooks = abortHooks.toList()
            abortHooks.clear()
            for (hook in hooks) {
                runCatching { hook.invoke() }
            }
            val pending = futures.toList()
            futures.clear()
            for (f in pending) {
                runCatching { f.cancel(true) }
            }
        }
    }

    private val threadSeq = AtomicInteger(1)
    private val pool = ThreadPoolExecutor(
        poolSize,
        poolSize,
        30L,
        TimeUnit.SECONDS,
        LinkedBlockingQueue(),
    ) { runnable ->
        Thread(runnable, "osmat-magpie-fanout-${threadSeq.getAndIncrement()}").apply {
            isDaemon = true
        }
    }.apply { allowCoreThreadTimeOut(true) }

    fun execute(
        tasks: Map<String, Callable<MagpieCloudGatewayClient.GatewayCallResult>>,
        totalTimeoutMs: Long,
        handle: FanoutHandle = FanoutHandle(),
    ): Map<String, MagpieCloudGatewayClient.GatewayCallResult> {
        if (handle.isCancelled()) {
            return tasks.mapValues { abortedResult() }
        }
        val futures = LinkedHashMap<String, Future<MagpieCloudGatewayClient.GatewayCallResult>>(tasks.size)
        for ((name, task) in tasks) {
            val fut = pool.submit(task)
            handle.trackFuture(fut)
            futures[name] = fut
        }
        val deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(totalTimeoutMs.coerceAtLeast(1L))
        val out = LinkedHashMap<String, MagpieCloudGatewayClient.GatewayCallResult>(tasks.size)
        for ((name, fut) in futures) {
            if (handle.isCancelled()) {
                fut.cancel(true)
                out[name] = abortedResult()
                continue
            }
            val remainingNanos = (deadlineNanos - System.nanoTime()).coerceAtLeast(0L)
            out[name] = try {
                if (remainingNanos == 0L && !fut.isDone) {
                    fut.cancel(true)
                    timeoutResult()
                } else {
                    fut.get(remainingNanos, TimeUnit.NANOSECONDS)
                }
            } catch (_: TimeoutException) {
                fut.cancel(true)
                timeoutResult()
            } catch (_: CancellationException) {
                if (handle.isCancelled()) abortedResult() else timeoutResult()
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                fut.cancel(true)
                if (handle.isCancelled()) abortedResult() else timeoutResult()
            } catch (_: Exception) {
                fut.cancel(true)
                if (handle.isCancelled()) abortedResult() else timeoutResult()
            }
        }
        return out
    }

    companion object {
        const val DEFAULT_POOL_SIZE = 32
        val SHARED = MagpieFanoutCoordinator(DEFAULT_POOL_SIZE)

        private fun defaultMonotonicClockMs(): Long {
            val elapsed = SystemClock.elapsedRealtime()
            return if (elapsed > 0L) elapsed else TimeUnit.NANOSECONDS.toMillis(System.nanoTime())
        }

        private fun timeoutResult(): MagpieCloudGatewayClient.GatewayCallResult =
            MagpieCloudGatewayClient.GatewayCallResult(
                ok = false,
                status = 504,
                bodyJson = """{"ok":false,"error":"TIMEOUT"}""",
                errorCode = "TIMEOUT",
            )

        private fun abortedResult(): MagpieCloudGatewayClient.GatewayCallResult =
            MagpieCloudGatewayClient.GatewayCallResult(
                ok = false,
                status = 499,
                bodyJson = """{"ok":false,"error":"MAGPIE_REQUEST_ABORTED","code":"MAGPIE_REQUEST_ABORTED","message":"Magpie fanout cancelled."}""",
                errorCode = "MAGPIE_REQUEST_ABORTED",
            )
    }
}
