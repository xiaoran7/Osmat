package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneWireKeyPool
import dev.tanner.osmat.keepalive.PhoneWireUrlAndRedaction
import dev.tanner.osmat.security.ApiKeyFailureInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

/**
 * Unit tests for [PhoneWireKeyPool] and [PhoneDirectWireClient] pre-first-delta 401/429 failover,
 * post-delta no-retry invariant, and full-pool secret redaction.
 * Author: Tanner
 */
class PhoneWireKeyPoolFailoverTest {
    private fun withMockServer(
        handler: (authHeader: String?, attempt: Int) -> Triple<Int, Map<String, String>, String>,
        block: (baseUrl: String, receivedAuth: List<String>) -> Unit,
    ) {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val count = AtomicInteger(0)
        val received = CopyOnWriteArrayList<String>()
        server.createContext("/v1/chat/completions") { ex ->
            val auth = ex.requestHeaders.getFirst("Authorization").orEmpty()
            received.add(auth)
            ex.requestBody.use { it.readBytes() }
            val (status, headers, body) = handler(auth, count.incrementAndGet())
            headers.forEach { (k, v) -> ex.responseHeaders.add(k, v) }
            val bytes = body.toByteArray(StandardCharsets.UTF_8)
            ex.sendResponseHeaders(status, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            block("http://127.0.0.1:${server.address.port}", received)
        } finally {
            server.stop(0)
        }
    }

    private fun okSse(text: String): String =
        "data: {\"choices\":[{\"delta\":{\"content\":\"$text\"}}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"

    @Test
    fun failsOverImmediatelyOn401Quota429AndTransient429BeforeFirstDelta() {
        val k1 = "sk-revoked-111111"
        val k2 = "sk-quota-222222"
        val k3 = "sk-ratelimit-333333"
        val k4 = "sk-healthy-444444"
        val reported = CopyOnWriteArrayList<ApiKeyFailureInfo>()

        withMockServer(
            handler = { auth, _ ->
                when (auth) {
                    "Bearer $k1" -> Triple(401, mapOf("Content-Type" to "application/json"), """{"error":"invalid_api_key"}""")
                    "Bearer $k2" -> Triple(429, mapOf("Content-Type" to "application/json"), """{"error":"insufficient_quota"}""")
                    "Bearer $k3" -> Triple(429, mapOf("Content-Type" to "application/json", "retry-after-ms" to "15000"), """{"error":"rate_limit_exceeded"}""")
                    "Bearer $k4" -> Triple(200, mapOf("Content-Type" to "text/event-stream"), okSse("recovered"))
                    else -> Triple(500, mapOf("Content-Type" to "application/json"), """{"error":"unexpected"}""")
                }
            },
        ) { baseUrl, receivedAuth ->
            val client = PhoneDirectWireClient()
            val outcome = client.streamAgentTurn(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = baseUrl,
                    apiKey = k1,
                    apiKeyPool = listOf(k1, k2, k3, k4),
                    onApiKeyFailure = { reported.add(it) },
                    modelId = "gpt-4o-mini",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                ),
            )
            assertTrue(outcome.ok)
            assertEquals("recovered", outcome.text)
            assertEquals(listOf("Bearer $k1", "Bearer $k2", "Bearer $k3", "Bearer $k4"), receivedAuth)
            assertEquals(3, reported.size)
            assertEquals(ApiKeyFailureInfo(k1, 401, null, false), reported[0])
            assertEquals(ApiKeyFailureInfo(k2, 429, null, true), reported[1])
            assertEquals(ApiKeyFailureInfo(k3, 429, 15_000L, false), reported[2])
        }
    }

    @Test
    fun backsOffTransient429OnlyAfterExhaustingAllHealthyKeysInRound() {
        val controller = PhoneWireKeyPool.Controller(
            apiKey = "sk-key-one-111111",
            apiKeyPool = listOf("sk-key-one-111111", "sk-key-two-222222"),
            maxRetries = 1,
        )
        // First key hits transient 429 -> immediately switches to second key without waiting
        val d1 = controller.onHttpFailure(429, "rate limit", retryAfterMsHeader = "200")
        assertTrue(d1 is PhoneWireKeyPool.FailureDecision.SwitchKey)
        assertEquals("sk-key-two-222222", controller.currentKey())

        // Second key hits transient 429 -> all keys exhausted, wait max Retry-After and retry round 1
        val d2 = controller.onHttpFailure(429, "rate limit", retryAfterMsHeader = "400")
        assertTrue(d2 is PhoneWireKeyPool.FailureDecision.WaitRetry)
        assertEquals(400L, (d2 as PhoneWireKeyPool.FailureDecision.WaitRetry).delayMs)
        assertEquals("sk-key-one-111111", controller.currentKey())
        assertEquals(1, controller.currentRetryRound())

        // After firstDeltaEmitted -> must abort immediately without switching keys or waiting
        val postDelta = controller.onHttpFailure(429, "rate limit", firstDeltaEmitted = true)
        assertTrue(postDelta is PhoneWireKeyPool.FailureDecision.Abort)
        val (canRetryNet, _) = controller.onTransientNetworkError(firstDeltaEmitted = true)
        assertFalse(canRetryNet)
    }

    @Test
    fun neverRetriesOrSwitchesKeysAfterFirstDeltaEmitted() {
        val k1 = "sk-stream-111111"
        val k2 = "sk-backup-222222"
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val dispatches = AtomicInteger(0)
        server.createContext("/v1/chat/completions") { ex ->
            dispatches.incrementAndGet()
            ex.requestBody.use { it.readBytes() }
            ex.responseHeaders.add("Content-Type", "text/event-stream")
            // Truncated SSE stream after first delta (missing finish_reason / [DONE])
            val partial = "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n"
            val bytes = partial.toByteArray(StandardCharsets.UTF_8)
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val deltas = CopyOnWriteArrayList<String>()
            val outcome = PhoneDirectWireClient().streamAgentTurn(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "http://127.0.0.1:${server.address.port}",
                    apiKey = k1,
                    apiKeyPool = listOf(k1, k2),
                    modelId = "gpt-4o-mini",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                ),
                onTextDelta = { deltas.add(it) },
            )
            assertFalse(outcome.ok)
            assertEquals(1, dispatches.get())
            assertEquals(listOf("partial"), deltas)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun redactsEverySecretInCandidatePoolFromErrorStrings() {
        val k1 = "sk-pool-secret-alpha-1111"
        val k2 = "sk-pool-secret-beta-2222"
        val k3 = "sk-pool-secret-gamma-3333"

        val redactedDirect = PhoneWireUrlAndRedaction.redactErrorText(
            "Keys failed: $k1 and $k2 and $k3",
            listOf(k1, k2, k3),
        )
        assertFalse(redactedDirect.contains(k1))
        assertFalse(redactedDirect.contains(k2))
        assertFalse(redactedDirect.contains(k3))

        withMockServer(
            handler = { _, _ ->
                Triple(401, mapOf("Content-Type" to "application/json"), """{"error":"Rejected $k1 / $k2 / $k3"}""")
            },
        ) { baseUrl, _ ->
            val outcome = PhoneDirectWireClient().streamAgentTurn(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = baseUrl,
                    apiKey = k1,
                    apiKeyPool = listOf(k1, k2, k3),
                    modelId = "gpt-4o-mini",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                ),
            )
            assertFalse(outcome.ok)
            val err = outcome.errorMessage.orEmpty()
            assertFalse("Error leaked k1: $err", err.contains(k1))
            assertFalse("Error leaked k2: $err", err.contains(k2))
            assertFalse("Error leaked k3: $err", err.contains(k3))
        }
    }
}
