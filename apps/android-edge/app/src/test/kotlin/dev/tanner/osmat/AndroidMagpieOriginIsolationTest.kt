package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.magpie.MagpieModelProbeSupport
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.ModelProfilePatch
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.InetSocketAddress
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * JVM unit & loopback tests verifying Android Magpie origin isolation for `pinnedAccount`
 * and `reusePrimaryEndpoint` across profile switches, legacy gateway saves, wire turns,
 * model probes, and probe connection overrides.
 *
 * Author: Tanner
 */
class AndroidMagpieOriginIsolationTest {

    @Test
    fun `profile switch and legacy saveGatewayConfig detach reusePrimaryEndpoint, clear pinnedAccount, and preserve prevPrimaryBase`() {
        val dir = Files.createTempDirectory("osmat-magpie-origin-switch").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = dir)
            store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(
                        id = "prof_magpie",
                        name = "Magpie",
                        presetId = "custom",
                        baseUrl = "https://magpie-a.example.test/v1",
                        apiKey = "sk-magpie-a",
                        defaultModelId = "anthropic/claude-sonnet-4-5",
                    ),
                    ModelProfilePatch(
                        id = "prof_openai",
                        name = "OpenAI",
                        presetId = "openai",
                        baseUrl = "https://api.openai.example.test/v1",
                        apiKey = "sk-openai-b",
                        defaultModelId = "gpt-5.4",
                    ),
                ),
                activeModelProfileId = "prof_magpie",
            )
            store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = true,
                apiKey = "mp-secret-a",
                cfClientId = "cf-id-a",
                cfClientSecret = "cf-secret-a",
                pinnedAccount = "acct-magpie-a",
            )

            // 1. Profile switch away from Magpie detaches reusePrimaryEndpoint, clears all origin-bound secrets, and preserves Magpie URL
            store.saveGatewayConfig(activeModelProfileId = "prof_openai")
            val afterProfileSwitch = store.getMagpiePluginConfig()
            assertFalse(afterProfileSwitch.reusePrimaryEndpoint)
            assertEquals("https://magpie-a.example.test/v1", afterProfileSwitch.baseUrl)
            assertEquals("", afterProfileSwitch.apiKey)
            assertEquals("", afterProfileSwitch.cfClientId)
            assertEquals("", afterProfileSwitch.cfClientSecret)
            assertEquals("", afterProfileSwitch.pinnedAccount)
            assertEquals("", afterProfileSwitch.credentialOrigin)

            val client = MagpieCloudGatewayClient(store)
            val effAfterProfile = client.resolveEffectiveConnection()
            assertEquals("https://magpie-a.example.test/v1", effAfterProfile.baseUrl)
            assertEquals("", effAfterProfile.pinnedAccount)
            assertEquals("", client.publicConfigJson()["pinnedAccount"]?.jsonPrimitive?.content)

            // 2. Legacy saveGatewayConfig with reusePrimaryEndpoint = true and blank baseUrl also detaches and preserves prevPrimaryBase
            val legacyStore = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(dir, "legacy"))
            legacyStore.saveGatewayConfig(
                apiBaseUrl = "https://magpie-legacy.example.test/v1",
                apiKey = "sk-legacy-magpie",
                defaultModel = "anthropic/claude-sonnet-4-5",
            )
            legacyStore.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = true,
                cfClientId = "cf-legacy-id",
                cfClientSecret = "cf-legacy-secret",
                pinnedAccount = "acct-legacy",
            )
            legacyStore.saveGatewayConfig(
                apiBaseUrl = "https://thirdparty.example.test/v1",
                apiKey = "sk-thirdparty",
                defaultModel = "gpt-5.4",
            )
            val afterLegacySwitch = legacyStore.getMagpiePluginConfig()
            assertFalse(afterLegacySwitch.reusePrimaryEndpoint)
            assertEquals("https://magpie-legacy.example.test/v1", afterLegacySwitch.baseUrl)
            assertEquals("", afterLegacySwitch.apiKey)
            assertEquals("", afterLegacySwitch.cfClientId)
            assertEquals("", afterLegacySwitch.cfClientSecret)
            assertEquals("", afterLegacySwitch.pinnedAccount)
            assertEquals("", afterLegacySwitch.credentialOrigin)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `wire turns and model probes to switched provider emit zero Magpie or CF-Access headers and restore on switch-back`() {
        val dir = Files.createTempDirectory("osmat-magpie-wire-probe-isolation").toFile()
        val magpieWireHeaders = AtomicReference<Map<String, String>>(emptyMap())
        val magpieProbeHeaders = AtomicReference<Map<String, String>>(emptyMap())
        val switchedWireHeaders = AtomicReference<Map<String, String>>(emptyMap())
        val switchedProbeHeaders = AtomicReference<Map<String, String>>(emptyMap())

        val magpieServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val switchedServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            fun captureHeaders(raw: com.sun.net.httpserver.Headers): Map<String, String> =
                raw.entries.associate { (k, v) -> k.lowercase() to v.firstOrNull().orEmpty() }

            fun installHandlers(
                srv: HttpServer,
                wireRef: AtomicReference<Map<String, String>>,
                probeRef: AtomicReference<Map<String, String>>,
            ) {
                srv.createContext("/") { ex ->
                    if (ex.requestURI.path.endsWith("/models")) {
                        probeRef.set(captureHeaders(ex.requestHeaders))
                        val b = """{"data":[{"id":"gpt-4.1","owned_by":"openai"}]}""".toByteArray(StandardCharsets.UTF_8)
                        ex.responseHeaders.add("Content-Type", "application/json")
                        ex.sendResponseHeaders(200, b.size.toLong())
                        ex.responseBody.use { it.write(b) }
                    } else {
                        wireRef.set(captureHeaders(ex.requestHeaders))
                        val sse = "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
                        val b = sse.toByteArray(StandardCharsets.UTF_8)
                        ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
                        ex.sendResponseHeaders(200, b.size.toLong())
                        ex.responseBody.use { it.write(b) }
                    }
                }
            }

            installHandlers(magpieServer, magpieWireHeaders, magpieProbeHeaders)
            installHandlers(switchedServer, switchedWireHeaders, switchedProbeHeaders)
            magpieServer.start()
            switchedServer.start()

            val magpieUrl = "http://127.0.0.1:${magpieServer.address.port}/v1"
            val switchedUrl = "http://127.0.0.1:${switchedServer.address.port}/v1"

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = dir)
            store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(
                        id = "prof_magpie",
                        name = "Magpie",
                        presetId = "custom",
                        baseUrl = magpieUrl,
                        apiKey = "sk-magpie",
                        defaultModelId = "gpt-5.4",
                    ),
                    ModelProfilePatch(
                        id = "prof_other",
                        name = "Other",
                        presetId = "openai",
                        baseUrl = switchedUrl,
                        apiKey = "sk-other",
                        defaultModelId = "gpt-5.4",
                    ),
                ),
                activeModelProfileId = "prof_magpie",
            )
            store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = true,
                cfClientId = "cf-id-1",
                cfClientSecret = "cf-secret-1",
                pinnedAccount = "acct-magpie-1",
            )

            val magpieClient = MagpieCloudGatewayClient(store)
            val runner = OnDeviceAgentRunner(
                context = null,
                wireClient = PhoneDirectWireClient(),
                configStore = store,
                posixShell = EmbeddedPosixShell(File(dir, "ws")),
                shizukuExecutor = null,
                nowPlayingController = null,
                magpieClient = magpieClient,
            )

            // Baseline on Magpie: wire turn & model probe include Magpie headers
            val magpieProbeBefore = magpieClient.probeModelsWithMetadata()
            assertTrue(magpieProbeBefore.ok)
            assertEquals("1", magpieProbeHeaders.get()["x-magpie-prices"])
            assertEquals("1", magpieProbeHeaders.get()["x-magpie-drawers"])

            val magpieTurnBefore = runBlocking {
                runner.runStreaming(
                    params = OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-before",
                        sessionId = "sess-magpie-1",
                        prompt = "hi",
                        wireProtocol = "chat_completions",
                        modelId = "gpt-5.4",
                    ),
                    onSseEvent = { _, _ -> },
                )
            }
            assertTrue("Expected magpieTurnBefore.ok, got: ${magpieTurnBefore.errorMessage}", magpieTurnBefore.ok)
            assertEquals("sess-magpie-1", magpieWireHeaders.get()["x-magpie-session"])
            assertEquals("acct-magpie-1", magpieWireHeaders.get()["x-magpie-account"])

            // Switch primary provider away from Magpie
            store.saveGatewayConfig(activeModelProfileId = "prof_other")

            val switchedProbe = magpieClient.probeModelsWithMetadata()
            assertTrue(switchedProbe.ok)
            val probeHdrs = switchedProbeHeaders.get()
            assertNull(probeHdrs["x-magpie-account"])
            assertNull(probeHdrs["x-magpie-session"])
            assertNull(probeHdrs["x-magpie-prices"])
            assertNull(probeHdrs["x-magpie-drawers"])
            assertNull(probeHdrs["cf-access-client-id"])
            assertNull(probeHdrs["cf-access-client-secret"])

            val switchedTurn = runBlocking {
                runner.runStreaming(
                    params = OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-switched",
                        sessionId = "sess-other-1",
                        prompt = "hi",
                        wireProtocol = "chat_completions",
                        modelId = "gpt-5.4",
                    ),
                    onSseEvent = { _, _ -> },
                )
            }
            assertTrue("Expected switchedTurn.ok, got: ${switchedTurn.errorMessage}", switchedTurn.ok)
            val wireHdrs = switchedWireHeaders.get()
            assertNull(wireHdrs["x-magpie-account"])
            assertNull(wireHdrs["x-magpie-session"])
            assertNull(wireHdrs["x-magpie-prices"])
            assertNull(wireHdrs["x-magpie-drawers"])
            assertNull(wireHdrs["cf-access-client-id"])
            assertNull(wireHdrs["cf-access-client-secret"])

            // Switch back to Magpie: saved Magpie URL is preserved, so same-origin Magpie routing resumes
            magpieProbeHeaders.set(emptyMap())
            magpieWireHeaders.set(emptyMap())
            store.saveGatewayConfig(activeModelProfileId = "prof_magpie")

            val magpieProbeBack = magpieClient.probeModelsWithMetadata()
            assertTrue(magpieProbeBack.ok)
            assertEquals("1", magpieProbeHeaders.get()["x-magpie-prices"])
            assertEquals("1", magpieProbeHeaders.get()["x-magpie-drawers"])

            val magpieTurnBack = runBlocking {
                runner.runStreaming(
                    params = OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-back",
                        sessionId = "sess-magpie-back",
                        prompt = "hi",
                        wireProtocol = "chat_completions",
                        modelId = "gpt-5.4",
                    ),
                    onSseEvent = { _, _ -> },
                )
            }
            assertTrue("Expected magpieTurnBack.ok, got: ${magpieTurnBack.errorMessage}", magpieTurnBack.ok)
            assertEquals("sess-magpie-back", magpieWireHeaders.get()["x-magpie-session"])
            assertNull("Cleared pinnedAccount must stay empty until re-pinned", magpieWireHeaders.get()["x-magpie-account"])
        } finally {
            magpieServer.stop(0)
            switchedServer.stop(0)
            dir.deleteRecursively()
        }
    }

    @Test
    fun `pinnedAccount alone binds credentialOrigin, wipes on origin change unless explicit or changed, and gates publicJson`() {
        val dir = Files.createTempDirectory("osmat-magpie-pinned-origin").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = dir)
            val client = MagpieCloudGatewayClient(store)

            // 1. Saving pinnedAccount alone binds credentialOrigin
            val bound = store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = false,
                baseUrl = "https://magpie-1.example.test/v1",
                pinnedAccount = "acct-shared",
            )
            assertEquals("acct-shared", bound.pinnedAccount)
            assertEquals("https://magpie-1.example.test", bound.credentialOrigin)
            assertEquals("acct-shared", client.resolveEffectiveConnection().pinnedAccount)
            assertEquals("acct-shared", client.publicConfigJson()["pinnedAccount"]?.jsonPrimitive?.content)

            // 2. If credentialOrigin mismatches effective origin (e.g., stale state), resolveEffectiveConnection & publicConfigJson return ""
            store.putSecret("magpie_plugin_credential_origin", "https://stale.example.test")
            assertEquals("", client.resolveEffectiveConnection().pinnedAccount)
            assertEquals("", client.publicConfigJson()["pinnedAccount"]?.jsonPrimitive?.content)

            // Restore matching origin before testing saveConfig origin transitions
            store.putSecret("magpie_plugin_credential_origin", "https://magpie-1.example.test")

            // 3. Changing plugin origin with legacy same-value form echo (pinnedAccountExplicit = false) clears pinnedAccount
            val legacyEcho = store.saveMagpiePluginConfig(
                baseUrl = "https://magpie-2.example.test/v1",
                pinnedAccount = "acct-shared",
            )
            assertEquals("", legacyEcho.pinnedAccount)
            assertEquals("", legacyEcho.credentialOrigin)

            // 4. Changing plugin origin with a different pinnedAccount binds it to the new origin
            store.saveMagpiePluginConfig(
                baseUrl = "https://magpie-1.example.test/v1",
                pinnedAccount = "acct-shared",
            )
            val changedValue = store.saveMagpiePluginConfig(
                baseUrl = "https://magpie-2.example.test/v1",
                pinnedAccount = "acct-new-host",
            )
            assertEquals("acct-new-host", changedValue.pinnedAccount)
            assertEquals("https://magpie-2.example.test", changedValue.credentialOrigin)

            // 5. Loopback PATCH with pinnedAccountExplicit = true allows explicit re-entry of same account name on new origin
            LoopbackControlServer(requestedPort = 0, configStore = store).use { loopback ->
                val port = loopback.start()
                val req = HttpRequest.newBuilder(URI("http://127.0.0.1:$port/v1/plugins/magpie/config"))
                    .header("Content-Type", "application/json; charset=utf-8")
                    .method(
                        "PATCH",
                        HttpRequest.BodyPublishers.ofString(
                            """{"reusePrimaryEndpoint":false,"baseUrl":"https://magpie-3.example.test/v1","pinnedAccount":"acct-new-host","pinnedAccountExplicit":true}""",
                            StandardCharsets.UTF_8,
                        ),
                    )
                    .build()
                val res = HttpClient.newHttpClient().send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8))
                assertEquals(200, res.statusCode())
                val cfgObj = Json.parseToJsonElement(res.body()).jsonObject["config"]!!.jsonObject
                assertEquals("acct-new-host", cfgObj["pinnedAccount"]?.jsonPrimitive?.content)
                assertEquals("https://magpie-3.example.test", store.getMagpiePluginConfig().credentialOrigin)
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `resolveProbeConnection strips pinnedAccount on cross-origin override and preserves on same-origin`() {
        val eff = MagpieCloudGatewayClient.ResolvedConnection(
            baseUrl = "https://magpie-a.example.test/v1",
            apiKey = "sk-magpie-a",
            cfClientId = "cf-id-a",
            cfClientSecret = "cf-secret-a",
            pinnedAccount = "acct-a",
        )

        val sameOriginProbe = MagpieModelProbeSupport.resolveProbeConnection(
            eff = eff,
            baseUrlOverride = "https://magpie-a.example.test/v2",
        )
        assertEquals("acct-a", sameOriginProbe.pinnedAccount)

        val crossOriginProbe = MagpieModelProbeSupport.resolveProbeConnection(
            eff = eff,
            baseUrlOverride = "https://other.example.test/v1",
        )
        assertEquals("", crossOriginProbe.pinnedAccount)
        assertEquals("", crossOriginProbe.apiKey)
        assertEquals("", crossOriginProbe.cfClientId)
        assertEquals("", crossOriginProbe.cfClientSecret)
    }

    @Test
    fun `disabled loopback probe rejects reusePrimaryEndpoint true with dummy baseUrl and zero upstream hits while preserving explicit draft probe`() {
        val dir = Files.createTempDirectory("osmat-magpie-disabled-reuse").toFile()
        val primaryHits = AtomicInteger(0)
        val draftHits = AtomicInteger(0)
        val primaryServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val draftServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            fun installProbeResponder(srv: HttpServer, counter: AtomicInteger) {
                srv.createContext("/") { ex ->
                    counter.incrementAndGet()
                    val body = when (ex.requestURI.path) {
                        "/api/hello" -> """{"service":"magpie","version":"1.0"}"""
                        "/v1/models" -> """{"data":[{"id":"gpt-5"}]}"""
                        else -> """{"ok":true}"""
                    }.toByteArray(StandardCharsets.UTF_8)
                    ex.responseHeaders.add("Content-Type", "application/json")
                    ex.sendResponseHeaders(200, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                }
            }
            installProbeResponder(primaryServer, primaryHits)
            installProbeResponder(draftServer, draftHits)
            primaryServer.start()
            draftServer.start()

            val primaryUrl = "http://127.0.0.1:${primaryServer.address.port}"
            val draftUrl = "http://127.0.0.1:${draftServer.address.port}"

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = dir)
            store.saveGatewayConfig(
                apiBaseUrl = primaryUrl,
                apiKey = "sk-primary-stored-secret",
                defaultModel = "gpt-5.4",
            )
            store.saveMagpiePluginConfig(
                enabled = false,
                reusePrimaryEndpoint = true,
            )

            LoopbackControlServer(requestedPort = 0, configStore = store).use { loopback ->
                val port = loopback.start()
                val http = HttpClient.newHttpClient()

                fun postProbe(jsonBody: String): HttpResponse<String> {
                    val req = HttpRequest.newBuilder(URI("http://127.0.0.1:$port/v1/plugins/magpie/probe"))
                        .header("Content-Type", "application/json; charset=utf-8")
                        .POST(HttpRequest.BodyPublishers.ofString(jsonBody, StandardCharsets.UTF_8))
                        .build()
                    return http.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8))
                }

                // 1. Disabled + reusePrimaryEndpoint: true + dummy baseUrl -> 403 MAGPIE_PLUGIN_DISABLED with zero upstream hits
                val reuseRes = postProbe("""{"reusePrimaryEndpoint":true,"baseUrl":"https://dummy-draft.example.test"}""")
                assertEquals(403, reuseRes.statusCode())
                assertTrue(reuseRes.body().contains("MAGPIE_PLUGIN_DISABLED"))
                assertEquals(0, primaryHits.get())
                assertEquals(0, draftHits.get())

                // 2. Disabled + explicit draft baseUrl with reusePrimaryEndpoint omitted -> probes draft URL
                val omittedRes = postProbe("""{"baseUrl":"$draftUrl"}""")
                assertEquals(200, omittedRes.statusCode())
                assertTrue(omittedRes.body().contains("\"ok\":true"))
                assertEquals(0, primaryHits.get())
                val hitsAfterOmitted = draftHits.get()
                assertTrue(hitsAfterOmitted > 0)

                // 3. Disabled + explicit draft baseUrl with reusePrimaryEndpoint: false -> probes draft URL
                val falseRes = postProbe("""{"reusePrimaryEndpoint":false,"baseUrl":"$draftUrl"}""")
                assertEquals(200, falseRes.statusCode())
                assertTrue(falseRes.body().contains("\"ok\":true"))
                assertEquals(0, primaryHits.get())
                assertTrue(draftHits.get() > hitsAfterOmitted)
            }
        } finally {
            primaryServer.stop(0)
            draftServer.stop(0)
            dir.deleteRecursively()
        }
    }
}
