package dev.tanner.osmat

import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.magpie.MagpieFanoutCoordinator
import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Unit tests for monotonic TTL expiration in [MagpieFanoutCoordinator.DashboardCache].
 *
 * Author: Tanner
 */
class MagpieDashboardCacheMonotonicTest {

    private fun okResult(tag: String): MagpieCloudGatewayClient.GatewayCallResult =
        MagpieCloudGatewayClient.GatewayCallResult(
            ok = true,
            status = 200,
            bodyJson = """{"ok":true,"tag":"$tag"}""",
        )

    @Test
    fun `cache hits within monotonic ttl and expires at ttl boundary even from negative origin`() {
        val fakeClockMs = AtomicLong(-10_000L)
        val fetchCount = AtomicInteger(0)
        val cache = MagpieFanoutCoordinator.DashboardCache(
            ttlMs = 8_000L,
            maxEntries = 4,
            coalescedWaitTimeoutMs = 1_000L,
            monotonicClockMs = { fakeClockMs.get() },
        )

        val first = cache.getOrFetch("dash:primary", forceRefresh = false) {
            val n = fetchCount.incrementAndGet()
            okResult("v$n") to true
        }
        assertEquals(1, fetchCount.get())
        assertEquals("""{"ok":true,"tag":"v1"}""", first.bodyJson)

        // 7_999ms elapsed on monotonic clock -> still a cache hit.
        fakeClockMs.set(-2_001L)
        val hit = cache.getOrFetch("dash:primary", forceRefresh = false) {
            val n = fetchCount.incrementAndGet()
            okResult("v$n") to true
        }
        assertEquals(1, fetchCount.get())
        assertEquals("""{"ok":true,"tag":"v1"}""", hit.bodyJson)

        // 8_000ms elapsed on monotonic clock -> expired and refetched cleanly.
        fakeClockMs.set(-2_000L)
        val refreshed = cache.getOrFetch("dash:primary", forceRefresh = false) {
            val n = fetchCount.incrementAndGet()
            okResult("v$n") to true
        }
        assertEquals(2, fetchCount.get())
        assertEquals("""{"ok":true,"tag":"v2"}""", refreshed.bodyJson)
    }

    @Test
    fun `default monotonic clock falls back to nanoTime under jvm unit tests without stalling at zero`() {
        val fetchCount = AtomicInteger(0)
        val cache = MagpieFanoutCoordinator.DashboardCache(
            ttlMs = 40L,
            maxEntries = 4,
            coalescedWaitTimeoutMs = 1_000L,
        )

        val first = cache.getOrFetch("dash:default-clock", forceRefresh = false) {
            val n = fetchCount.incrementAndGet()
            okResult("v$n") to true
        }
        assertEquals(1, fetchCount.get())
        assertEquals("""{"ok":true,"tag":"v1"}""", first.bodyJson)

        Thread.sleep(80L)
        val refreshed = cache.getOrFetch("dash:default-clock", forceRefresh = false) {
            val n = fetchCount.incrementAndGet()
            okResult("v$n") to true
        }
        assertEquals(2, fetchCount.get())
        assertEquals("""{"ok":true,"tag":"v2"}""", refreshed.bodyJson)
    }
}
