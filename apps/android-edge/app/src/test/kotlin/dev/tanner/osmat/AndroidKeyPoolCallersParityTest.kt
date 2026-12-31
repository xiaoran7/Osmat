package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.LoopbackSidechat
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.suggestNextPrompt
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.AndroidKeyPoolRuntime
import dev.tanner.osmat.security.ModelApiKeyPatch
import dev.tanner.osmat.security.ModelProfilePatch
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.URL
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicReference

/**
 * Integration/unit tests verifying all six native Android callers wire [AndroidKeyPoolRuntime]
 * with rotation, failover, dream eligibility preservation, same-origin & explicit-override isolation.
 * Author: Tanner
 */
class AndroidKeyPoolCallersParityTest {
    @After
    fun tearDown() {
        AndroidKeyPoolRuntime.default.reset()
    }

    private class CapturingWireClient : PhoneDirectWireClient() {
        val agentRequests = CopyOnWriteArrayList<AgentWireRequest>()
        val turnRequests = CopyOnWriteArrayList<WireTurnRequest>()

        override fun streamTurn(request: WireTurnRequest, onDelta: (String) -> Unit): WireTurnOutcome {
            turnRequests.add(request)
            onDelta("turn-ok")
            return WireTurnOutcome(true, 200, request.protocol, "turn-ok")
        }

        override fun streamAgentTurn(
            request: AgentWireRequest,
            onThinkingDelta: (String) -> Unit,
            onTextDelta: (String) -> Unit,
        ): AgentWireOutcome {
            agentRequests.add(request)
            val text = when {
                request.sessionId?.startsWith("dream-") == true ->
                    """{"summary":"ok","topics":[{"fact":"f","keys":["kk"]}]}"""
                request.sessionId?.endsWith(":prompt-suggestion") == true -> "next step"
                else -> "hello"
            }
            onTextDelta(text)
            return AgentWireOutcome(true, 200, request.protocol, text = text)
        }
    }

    private fun withMultiKeyStore(
        baseUrl: String = "https://api.openai.com/v1",
        block: (SecureConfigStore, File, CapturingWireClient) -> Unit,
    ) {
        val dir = Files.createTempDirectory("osmat-callers-pool-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = dir)
            store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(
                        id = "prof_pool",
                        name = "Pool",
                        baseUrl = baseUrl,
                        defaultModelId = "gpt-4o-mini",
                        apiKeys = listOf(
                            ModelApiKeyPatch(id = "k1", label = "One", key = "sk-key-one-111111", enabled = true),
                            ModelApiKeyPatch(id = "k2", label = "Two", key = "sk-key-two-222222", enabled = true),
                        ),
                    ),
                ),
                activeModelProfileId = "prof_pool",
            )
            block(store, File(dir, "workspace").apply { mkdirs() }, CapturingWireClient())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun onDeviceAgentRunnerKeepsUseDreamsEnabledWhileRotatingAndPassesPoolToTurnsAndSuggestions() = withMultiKeyStore { store, ws, wire ->
        val runner = OnDeviceAgentRunner(
            context = null,
            wireClient = wire,
            configStore = store,
            posixShell = EmbeddedPosixShell(ws),
            shizukuExecutor = null,
            nowPlayingController = null,
        )
        // Advance cursor once so the agent turn starts on k2 (not storedCfg.apiKey == k1)
        val scope = AndroidKeyPoolRuntime.buildScopeKey("prof_pool", "https://api.openai.com/v1")
        AndroidKeyPoolRuntime.default.selectCandidateKeys(scope, listOf("sk-key-one-111111", "sk-key-two-222222"))

        val scheduledSuggestion = AtomicReference<(suspend () -> String?)?>(null)
        runBlocking {
            val summary = runner.runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "run-pool-1",
                    sessionId = "sess-pool-1",
                    prompt = "say hello",
                ),
                runControl = OnDeviceAgentRunner.AgentRunControl(
                    schedulePromptSuggestion = { _, block -> scheduledSuggestion.set(block) },
                ),
                onSseEvent = { _, _ -> },
            )
            assertTrue(summary.ok)
            assertNotNull(scheduledSuggestion.get())
            assertEquals("next step", scheduledSuggestion.get()!!.invoke())
        }

        // Persisted user message must remain dreamEligible == true even though rotated key != storedCfg.apiKey
        val session = store.getSession("sess-pool-1")
        assertNotNull(session)
        val userMsg = session!!.messages.first { it.role == "user" }
        assertTrue("useDreams must stay enabled when rotating across stored pool keys", userMsg.dreamEligible)

        // Agent turn received rotated pool starting with k2 + failure callback
        val turnReq = wire.agentRequests.first { it.sessionId == "sess-pool-1" }
        assertEquals("sk-key-two-222222", turnReq.apiKey)
        assertEquals(listOf("sk-key-two-222222", "sk-key-one-111111"), turnReq.apiKeyPool)
        assertNotNull(turnReq.onApiKeyFailure)

        // Prompt suggestion received rotated pool starting with k1 + failure callback
        val suggReq = wire.agentRequests.first { it.sessionId == "sess-pool-1:prompt-suggestion" }
        assertEquals("sk-key-one-111111", suggReq.apiKey)
        assertEquals(listOf("sk-key-one-111111", "sk-key-two-222222"), suggReq.apiKeyPool)
        assertNotNull(suggReq.onApiKeyFailure)
    }

    @Test
    fun onDeviceAgentRunnerIsolatesExplicitKeyOverrideAndDifferentOrigin() = withMultiKeyStore { store, ws, wire ->
        val runner = OnDeviceAgentRunner(
            context = null, wireClient = wire, configStore = store,
            posixShell = EmbeddedPosixShell(ws), shizukuExecutor = null, nowPlayingController = null,
        )
        runBlocking {
            runner.runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "run-explicit",
                    sessionId = "sess-explicit",
                    prompt = "explicit key",
                    apiKey = "sk-override-999999",
                ),
                onSseEvent = { _, _ -> },
            )
            runner.runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "run-other-origin",
                    sessionId = "sess-other-origin",
                    prompt = "other origin",
                    apiBaseUrl = "https://other.example.com/v1",
                ),
                onSseEvent = { _, _ -> },
            )
        }

        val explicitReq = wire.agentRequests.first { it.sessionId == "sess-explicit" }
        assertEquals("sk-override-999999", explicitReq.apiKey)
        assertEquals(listOf("sk-override-999999"), explicitReq.apiKeyPool)
        assertNull(explicitReq.onApiKeyFailure)
        assertFalse(store.getSession("sess-explicit")!!.messages.first { it.role == "user" }.dreamEligible)

        val otherOriginReq = wire.agentRequests.first { it.sessionId == "sess-other-origin" }
        assertEquals("", otherOriginReq.apiKey)
        assertTrue(otherOriginReq.apiKeyPool.isEmpty())
        assertNull(otherOriginReq.onApiKeyFailure)
    }

    @Test
    fun sidechatPromptSuggestionAndLoopbackRunsPassPoolAndIsolateOverrides() = withMultiKeyStore { store, ws, wire ->
        val json = Json { ignoreUnknownKeys = true }
        val sidechat = LoopbackSidechat(json, store, wire)
        val (scStatus, _) = sidechat.handle(
            """{"requestId":"sidechat-req-12345678","messages":[{"role":"user","content":"hi"}]}""",
        )
        assertEquals(200, scStatus)
        val scReq = wire.agentRequests.last()
        assertEquals(listOf("sk-key-one-111111", "sk-key-two-222222"), scReq.apiKeyPool)
        assertNotNull(scReq.onApiKeyFailure)

        // AndroidDreams summarization passes rotated pool + failure callback
        store.appendStructuredMessages(
            "sess-dream-src",
            "gpt-4o-mini",
            listOf(SecureConfigStore.StoredSessionMessage("user", "Remember blue theme", dreamEligible = true)),
        )

        // Direct suggestNextPrompt forwards pool + callback
        runBlocking {
            val out = suggestNextPrompt(
                wire = wire,
                baseUrl = "https://api.openai.com/v1",
                apiKey = "sk-key-two-222222",
                modelId = "gpt-4o-mini",
                protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                sessionId = "s1",
                headers = emptyMap(),
                user = "u",
                assistant = "a",
                apiKeyPool = listOf("sk-key-two-222222", "sk-key-one-111111"),
                onApiKeyFailure = {},
            )
            assertEquals("next step", out)
        }
        val directSuggReq = wire.agentRequests.last()
        assertEquals(listOf("sk-key-two-222222", "sk-key-one-111111"), directSuggReq.apiKeyPool)
        assertNotNull(directSuggReq.onApiKeyFailure)

        // LoopbackControlServer /v1/memory/dream and /v1/runs
        val token = UUID.randomUUID().toString()
        LoopbackControlServer(
            requestedPort = 0,
            configStore = store,
            wireClient = wire,
            posixShell = EmbeddedPosixShell(ws),
            authToken = token,
        ).use { server ->
            val port = server.start()
            fun postEndpoint(path: String, body: String): Int {
                val conn = URL("http://127.0.0.1:$port/v1/$path").openConnection() as HttpURLConnection
                conn.requestMethod = "POST"
                conn.doOutput = true
                conn.setRequestProperty("X-Osmat-Token", token)
                conn.setRequestProperty("Content-Type", "application/json")
                conn.outputStream.use { it.write(body.toByteArray(StandardCharsets.UTF_8)) }
                val code = conn.responseCode
                (if (code >= 400) conn.errorStream else conn.inputStream)?.use { it.readBytes() }
                return code
            }
            assertEquals(200, postEndpoint("memory/dream", """{"action":"run"}"""))
            val dreamReq = wire.agentRequests.last { it.sessionId?.startsWith("dream-") == true }
            assertEquals("sk-key-two-222222", dreamReq.apiKey)
            assertEquals(listOf("sk-key-two-222222", "sk-key-one-111111"), dreamReq.apiKeyPool)
            assertNotNull(dreamReq.onApiKeyFailure)

            assertEquals(200, postEndpoint("runs", """{"prompt":"hello from runs"}"""))
            val storedRunReq = wire.turnRequests.last()
            assertEquals(listOf("sk-key-one-111111", "sk-key-two-222222"), storedRunReq.apiKeyPool)
            assertNotNull(storedRunReq.onApiKeyFailure)

            assertEquals(200, postEndpoint("runs", """{"prompt":"override","apiKey":"sk-explicit-777777"}"""))
            val overrideRunReq = wire.turnRequests.last()
            assertEquals(listOf("sk-explicit-777777"), overrideRunReq.apiKeyPool)
            assertNull(overrideRunReq.onApiKeyFailure)
        }
    }

    @Test
    fun magpieModelProbeFailsOverOn401AndRedactsAllPoolSecretsOnFailure() {
        val k1 = "sk-probe-bad-111111"
        val k2 = "sk-probe-good-222222"
        val received = CopyOnWriteArrayList<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        var failAll = false
        server.createContext("/v1/models") { ex ->
            val auth = ex.requestHeaders.getFirst("Authorization").orEmpty()
            received.add(auth)
            val (status, body) = when {
                failAll -> 401 to """{"error":{"message":"Denied $k1 and $k2"}}"""
                auth == "Bearer $k1" -> 401 to """{"error":{"message":"revoked $k1"}}"""
                auth == "Bearer $k2" -> 200 to """{"data":[{"id":"gpt-4o-mini"}]}"""
                else -> 401 to """{"error":{"message":"unknown"}}"""
            }
            ex.responseHeaders.add("Content-Type", "application/json")
            val bytes = body.toByteArray(StandardCharsets.UTF_8)
            ex.sendResponseHeaders(status, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        val dir = Files.createTempDirectory("osmat-probe-pool-").toFile()
        try {
            val baseUrl = "http://127.0.0.1:${server.address.port}/v1"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = dir)
            store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(
                        id = "prof_probe",
                        name = "Local Probe",
                        baseUrl = baseUrl,
                        defaultModelId = "gpt-4o-mini",
                        apiKeys = listOf(
                            ModelApiKeyPatch(id = "k1", key = k1, enabled = true),
                            ModelApiKeyPatch(id = "k2", key = k2, enabled = true),
                        ),
                    ),
                ),
                activeModelProfileId = "prof_probe",
            )
            val client = MagpieCloudGatewayClient(store)
            val okRes = client.probeModelsWithMetadata(explicitProbe = true, profileId = "prof_probe")
            assertTrue(okRes.ok)
            assertEquals(listOf("Bearer $k1", "Bearer $k2"), received)
            val scope = AndroidKeyPoolRuntime.buildScopeKey("prof_probe", baseUrl)
            assertTrue(AndroidKeyPoolRuntime.default.isKeyCoolingDown(scope, k1))

            // All keys fail -> error message must redact every key in the pool
            failAll = true
            AndroidKeyPoolRuntime.default.reset()
            val errRes = client.probeModelsWithMetadata(explicitProbe = true, profileId = "prof_probe")
            assertFalse(errRes.ok)
            assertFalse("Probe error leaked k1: ${errRes.bodyJson}", errRes.bodyJson.contains(k1))
            assertFalse("Probe error leaked k2: ${errRes.bodyJson}", errRes.bodyJson.contains(k2))
        } finally {
            server.stop(0)
            dir.deleteRecursively()
        }
    }
}
