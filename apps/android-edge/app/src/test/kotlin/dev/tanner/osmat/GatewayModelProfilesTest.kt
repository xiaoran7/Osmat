package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.security.GatewayModelProfiles
import dev.tanner.osmat.security.ModelProfilePatch
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.StoredModelProfile
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class GatewayModelProfilesTest {
    private class BarrierBackingMap(
        private val delegate: MutableMap<String, String> = ConcurrentHashMap(),
    ) : MutableMap<String, String> by delegate {
        @Volatile var onAfterPut: ((String) -> Unit)? = null
        @Volatile var onAfterGet: ((String) -> Unit)? = null

        override fun put(key: String, value: String): String? {
            val prev = delegate.put(key, value)
            onAfterPut?.invoke(key)
            return prev
        }

        override fun get(key: String): String? {
            val value = delegate[key]
            onAfterGet?.invoke(key)
            return value
        }
    }

    private fun awaitThreadBlocked(threadRef: AtomicReference<Thread?>, timeoutMs: Long = 1_500L): Boolean {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        while (System.nanoTime() < deadline) {
            if (threadRef.get()?.state == Thread.State.BLOCKED) return true
            Thread.sleep(5)
        }
        return threadRef.get()?.state == Thread.State.BLOCKED
    }

    @Test
    fun sameOriginProfileSwitchAtomicallySwitchesAndClearsApiKeyWithoutLeakingPreviousKey() {
        val tempDir = Files.createTempDirectory("osmat-android-profiles-same-origin").toFile()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val backing = LinkedHashMap<String, String>()
            val store = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = tempDir)
            val sharedBase = "https://llm.internal.example.com/v1"

            // Save two same-origin profiles: A (with key) and B (no key)
            val initial = store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(
                        id = "prof_a",
                        name = "Gateway Keyed",
                        presetId = "custom",
                        baseUrl = sharedBase,
                        apiKey = "sk-same-origin-alpha-1111",
                        defaultModelId = "model-a",
                    ),
                    ModelProfilePatch(
                        id = "prof_b",
                        name = "Gateway Public",
                        presetId = "custom",
                        baseUrl = sharedBase,
                        apiKey = "",
                        defaultModelId = "model-b",
                    ),
                ),
                activeModelProfileId = "prof_a",
            )
            assertEquals("prof_a", initial.activeModelProfileId)
            assertEquals("sk-same-origin-alpha-1111", initial.apiKey)
            assertEquals("model-a", initial.defaultModel)

            // Switch to same-origin profile B (no key) -> active apiKey MUST be cleared, NOT reusing A's key
            val switchedToB = store.saveGatewayConfig(activeModelProfileId = "prof_b")
            assertEquals("prof_b", switchedToB.activeModelProfileId)
            assertEquals(sharedBase, switchedToB.apiBaseUrl)
            assertEquals("model-b", switchedToB.defaultModel)
            assertEquals("", switchedToB.apiKey)
            assertFalse(switchedToB.toPublicJson()["hasApiKey"]?.jsonPrimitive?.booleanOrNull == true)

            // Switch back to A -> A's key is atomically restored
            val switchedBackToA = store.saveGatewayConfig(activeModelProfileId = "prof_a")
            assertEquals("prof_a", switchedBackToA.activeModelProfileId)
            assertEquals("sk-same-origin-alpha-1111", switchedBackToA.apiKey)
            assertEquals("model-a", switchedBackToA.defaultModel)

            // Give B its own distinct key on the same origin, then switch A <-> B
            store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(id = "prof_a", name = "Gateway Keyed", presetId = "custom", baseUrl = sharedBase, defaultModelId = "model-a"),
                    ModelProfilePatch(id = "prof_b", name = "Gateway Secondary", presetId = "custom", baseUrl = sharedBase, apiKey = "sk-same-origin-beta-2222", defaultModelId = "model-b"),
                ),
                activeModelProfileId = "prof_b",
            )
            assertEquals("sk-same-origin-beta-2222", store.getGatewayConfig().apiKey)
            assertEquals("sk-same-origin-alpha-1111", store.saveGatewayConfig(activeModelProfileId = "prof_a").apiKey)
            assertEquals("sk-same-origin-beta-2222", store.saveGatewayConfig(activeModelProfileId = "prof_b").apiKey)

            // Restart simulation: reload from encrypted backingMap
            val reloaded = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = tempDir)
            assertEquals("prof_b", reloaded.getGatewayConfig().activeModelProfileId)
            assertEquals("sk-same-origin-beta-2222", reloaded.getGatewayConfig().apiKey)
            val afterRestartSwitchA = reloaded.saveGatewayConfig(activeModelProfileId = "prof_a")
            assertEquals("sk-same-origin-alpha-1111", afterRestartSwitchA.apiKey)
            assertEquals("model-a", afterRestartSwitchA.defaultModel)

            // Backing map must never contain plaintext keys
            val allCiphertext = backing.values.joinToString("\n")
            assertFalse(allCiphertext.contains("sk-same-origin-alpha-1111"))
            assertFalse(allCiphertext.contains("sk-same-origin-beta-2222"))
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun crossOriginSwitchAfterRestartPreservesBothKeysAndSupportsCopyKeyFromProfileId() {
        val tempDir = Files.createTempDirectory("osmat-android-profiles-cross-origin").toFile()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val backing = LinkedHashMap<String, String>()
            val store = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = tempDir)

            store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(
                        id = "prof_openai",
                        name = "OpenAI",
                        presetId = "openai",
                        baseUrl = "https://api.openai.com",
                        apiKey = "sk-openai-android-8888",
                        defaultModelId = "gpt-4o",
                    ),
                    ModelProfilePatch(
                        id = "prof_deepseek",
                        name = "DeepSeek",
                        presetId = "deepseek",
                        baseUrl = "https://api.deepseek.com",
                        apiKey = "sk-deepseek-android-9999",
                        defaultModelId = "deepseek-chat",
                    ),
                ),
                activeModelProfileId = "prof_openai",
            )

            // Restart and switch across origins -> neither credential is lost
            val reloaded = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = tempDir)
            val switchedDeepSeek = reloaded.saveGatewayConfig(activeModelProfileId = "prof_deepseek")
            assertEquals("https://api.deepseek.com", switchedDeepSeek.apiBaseUrl)
            assertEquals("sk-deepseek-android-9999", switchedDeepSeek.apiKey)
            assertEquals("deepseek-chat", switchedDeepSeek.defaultModel)

            val switchedOpenAi = reloaded.saveGatewayConfig(activeModelProfileId = "prof_openai")
            assertEquals("https://api.openai.com", switchedOpenAi.apiBaseUrl)
            assertEquals("sk-openai-android-8888", switchedOpenAi.apiKey)

            // Duplicate OpenAI via copyKeyFromProfileId (same origin copies key; cross-origin does not)
            val duplicated = reloaded.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(id = "prof_openai", name = "OpenAI", presetId = "openai", baseUrl = "https://api.openai.com", defaultModelId = "gpt-4o"),
                    ModelProfilePatch(id = "prof_deepseek", name = "DeepSeek", presetId = "deepseek", baseUrl = "https://api.deepseek.com", defaultModelId = "deepseek-chat"),
                    ModelProfilePatch(
                        id = "prof_openai_copy",
                        name = "OpenAI (Copy)",
                        presetId = "openai",
                        baseUrl = "https://api.openai.com",
                        copyKeyFromProfileId = "prof_openai",
                        defaultModelId = "gpt-4o",
                    ),
                    ModelProfilePatch(
                        id = "prof_cross_origin_spoof",
                        name = "Cross Origin Spoof",
                        presetId = "custom",
                        baseUrl = "https://evil.example.com",
                        copyKeyFromProfileId = "prof_openai",
                        defaultModelId = "gpt-4o",
                    ),
                ),
                activeModelProfileId = "prof_openai_copy",
            )
            assertEquals("sk-openai-android-8888", duplicated.apiKey)
            assertEquals("", duplicated.modelProfiles.first { it.id == "prof_cross_origin_spoof" }.apiKey)

            // Public JSON never leaks raw keys
            val pubProfiles = duplicated.toPublicJson()["modelProfiles"]!!.jsonArray
            for (entry in pubProfiles) {
                assertEquals("", entry.jsonObject["apiKey"]?.jsonPrimitive?.contentOrNull)
            }
            assertTrue(pubProfiles.first { it.jsonObject["id"]?.jsonPrimitive?.contentOrNull == "prof_openai_copy" }.jsonObject["hasApiKey"]?.jsonPrimitive?.booleanOrNull == true)

            // Probe isolation: omitted profileId -> null; keyless profile -> ""; keyed same-origin -> key
            assertNull(reloaded.resolveProfileApiKeyForProbe(null, "https://api.openai.com"))
            assertEquals("sk-openai-android-8888", reloaded.resolveProfileApiKeyForProbe("prof_openai_copy", "https://api.openai.com"))
            assertEquals("", reloaded.resolveProfileApiKeyForProbe("prof_cross_origin_spoof", "https://evil.example.com"))
            assertEquals("", reloaded.resolveProfileApiKeyForProbe("prof_openai_copy", "https://other.example.com"))
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun concurrentGetGatewayConfigNeverMixesCrossOriginProfilesAcrossStorageBarriers() {
        val tempDir = Files.createTempDirectory("osmat-android-profiles-concurrency-barrier").toFile()
        val pool = Executors.newFixedThreadPool(2)
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val backing = BarrierBackingMap()
            val store = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = tempDir)

            val alphaBase = "https://alpha.example.test/v1"
            val alphaKey = "synth-alpha-cred-1111"
            val alphaModel = "alpha-model-v1"
            val betaBase = "https://beta.example.test/v1"
            val betaKey = "synth-beta-cred-2222"
            val betaModel = "beta-model-v2"

            store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(
                        id = "prof_alpha",
                        name = "Alpha",
                        presetId = "custom",
                        baseUrl = alphaBase,
                        apiKey = alphaKey,
                        defaultModelId = alphaModel,
                    ),
                    ModelProfilePatch(
                        id = "prof_beta",
                        name = "Beta",
                        presetId = "custom",
                        baseUrl = betaBase,
                        apiKey = betaKey,
                        defaultModelId = betaModel,
                    ),
                ),
                activeModelProfileId = "prof_alpha",
            )

            // 1. Write barrier: pause writer immediately after writing gateway_api_base_url (before gateway_api_key/model).
            val urlWritten = CountDownLatch(1)
            val releaseWriter = CountDownLatch(1)
            val writerBarrierArmed = AtomicBoolean(true)
            backing.onAfterPut = { storageKey ->
                if (storageKey == "gateway_api_base_url" && writerBarrierArmed.compareAndSet(true, false)) {
                    urlWritten.countDown()
                    assertTrue("Writer barrier timed out", releaseWriter.await(3, TimeUnit.SECONDS))
                }
            }

            val writerFuture = pool.submit<SecureConfigStore.StandaloneGatewayConfig> {
                store.saveGatewayConfig(activeModelProfileId = "prof_beta")
            }
            assertTrue("Writer did not reach gateway_api_base_url barrier", urlWritten.await(3, TimeUnit.SECONDS))

            val readerThread = AtomicReference<Thread?>(null)
            val readerEntering = CountDownLatch(1)
            val readerFuture = pool.submit<SecureConfigStore.StandaloneGatewayConfig> {
                readerThread.set(Thread.currentThread())
                readerEntering.countDown()
                store.getGatewayConfig()
            }
            assertTrue("Reader did not start", readerEntering.await(3, TimeUnit.SECONDS))
            assertTrue("Reader must block on configLock while writer is mid-switch", awaitThreadBlocked(readerThread))
            assertFalse("Reader must not complete while writer holds configLock mid-switch", readerFuture.isDone)

            releaseWriter.countDown()
            val writtenBeta = writerFuture.get(3, TimeUnit.SECONDS)
            val readAfterWrite = readerFuture.get(3, TimeUnit.SECONDS)
            backing.onAfterPut = null

            assertEquals("prof_beta", writtenBeta.activeModelProfileId)
            assertEquals("prof_beta", readAfterWrite.activeModelProfileId)
            assertEquals(betaBase, readAfterWrite.apiBaseUrl)
            assertEquals(betaKey, readAfterWrite.apiKey)
            assertEquals(betaModel, readAfterWrite.defaultModel)

            // 2. Read barrier: pause reader immediately after reading gateway_api_base_url while switching back to Alpha.
            val urlRead = CountDownLatch(1)
            val releaseReader = CountDownLatch(1)
            val readerBarrierArmed = AtomicBoolean(true)
            backing.onAfterGet = { storageKey ->
                if (storageKey == "gateway_api_base_url" && readerBarrierArmed.compareAndSet(true, false)) {
                    urlRead.countDown()
                    assertTrue("Reader barrier timed out", releaseReader.await(3, TimeUnit.SECONDS))
                }
            }

            val pinnedReaderFuture = pool.submit<SecureConfigStore.StandaloneGatewayConfig> {
                store.getGatewayConfig()
            }
            assertTrue("Reader did not reach gateway_api_base_url read barrier", urlRead.await(3, TimeUnit.SECONDS))

            val writerThread = AtomicReference<Thread?>(null)
            val writerEntering = CountDownLatch(1)
            val switchBackFuture = pool.submit<SecureConfigStore.StandaloneGatewayConfig> {
                writerThread.set(Thread.currentThread())
                writerEntering.countDown()
                store.saveGatewayConfig(activeModelProfileId = "prof_alpha")
            }
            assertTrue("Writer did not start", writerEntering.await(3, TimeUnit.SECONDS))
            assertTrue("Writer must block on configLock while reader is mid-snapshot", awaitThreadBlocked(writerThread))
            assertFalse("Writer must not complete while reader holds configLock", switchBackFuture.isDone)

            releaseReader.countDown()
            val readBeforeSwitch = pinnedReaderFuture.get(3, TimeUnit.SECONDS)
            val writtenAlpha = switchBackFuture.get(3, TimeUnit.SECONDS)
            backing.onAfterGet = null

            // Reader must observe the complete Beta snapshot (never mixing Beta URL with Alpha key/model).
            assertEquals("prof_beta", readBeforeSwitch.activeModelProfileId)
            assertEquals(betaBase, readBeforeSwitch.apiBaseUrl)
            assertEquals(betaKey, readBeforeSwitch.apiKey)
            assertEquals(betaModel, readBeforeSwitch.defaultModel)

            // Writer then commits the complete Alpha snapshot.
            assertEquals("prof_alpha", writtenAlpha.activeModelProfileId)
            assertEquals(alphaBase, writtenAlpha.apiBaseUrl)
            assertEquals(alphaKey, writtenAlpha.apiKey)
            assertEquals(alphaModel, writtenAlpha.defaultModel)
        } finally {
            pool.shutdownNow()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun concurrentSingleEndpointAndProfileSwitchesNeverProduceMixedSnapshots() {
        val tempDir = Files.createTempDirectory("osmat-android-profiles-concurrency-stress").toFile()
        val pool = Executors.newFixedThreadPool(4)
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val backing = BarrierBackingMap()
            val store = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = tempDir)

            data class ExpectedTuple(val activeId: String, val baseUrl: String, val apiKey: String, val defaultModel: String)
            val alpha = ExpectedTuple("prof_alpha", "https://alpha.example.test/v1", "synth-alpha-cred-1111", "alpha-model")
            val beta = ExpectedTuple("prof_beta", "https://beta.example.test/v1", "synth-beta-cred-2222", "beta-model")
            val betaKeyless = ExpectedTuple("prof_beta_open", "https://beta.example.test/v1", "", "beta-open-model")
            val validTuples = setOf(alpha, beta, betaKeyless)

            store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(id = alpha.activeId, name = "Alpha", presetId = "custom", baseUrl = alpha.baseUrl, apiKey = alpha.apiKey, defaultModelId = alpha.defaultModel),
                    ModelProfilePatch(id = beta.activeId, name = "Beta", presetId = "custom", baseUrl = beta.baseUrl, apiKey = beta.apiKey, defaultModelId = beta.defaultModel),
                    ModelProfilePatch(id = betaKeyless.activeId, name = "Beta Open", presetId = "custom", baseUrl = betaKeyless.baseUrl, apiKey = "", defaultModelId = betaKeyless.defaultModel),
                ),
                activeModelProfileId = alpha.activeId,
            )

            // Also verify single-endpoint save write barrier blocks concurrent getGatewayConfig().
            val singleUrlWritten = CountDownLatch(1)
            val releaseSingleWriter = CountDownLatch(1)
            val singleBarrierArmed = AtomicBoolean(true)
            backing.onAfterPut = { storageKey ->
                if (storageKey == "gateway_api_base_url" && singleBarrierArmed.compareAndSet(true, false)) {
                    singleUrlWritten.countDown()
                    assertTrue("Single-endpoint writer barrier timed out", releaseSingleWriter.await(3, TimeUnit.SECONDS))
                }
            }
            val singleWriterFuture = pool.submit<SecureConfigStore.StandaloneGatewayConfig> {
                store.saveGatewayConfig(
                    apiBaseUrl = "https://gamma.example.test/v1",
                    apiKey = "synth-gamma-cred-3333",
                    defaultModel = "gamma-model",
                )
            }
            assertTrue(singleUrlWritten.await(3, TimeUnit.SECONDS))
            val singleReaderThread = AtomicReference<Thread?>(null)
            val singleReaderEntering = CountDownLatch(1)
            val singleReaderFuture = pool.submit<SecureConfigStore.StandaloneGatewayConfig> {
                singleReaderThread.set(Thread.currentThread())
                singleReaderEntering.countDown()
                store.getGatewayConfig()
            }
            assertTrue(singleReaderEntering.await(3, TimeUnit.SECONDS))
            assertTrue("Reader must block during single-endpoint save", awaitThreadBlocked(singleReaderThread))
            releaseSingleWriter.countDown()
            singleWriterFuture.get(3, TimeUnit.SECONDS)
            val singleRead = singleReaderFuture.get(3, TimeUnit.SECONDS)
            backing.onAfterPut = null
            assertEquals("https://gamma.example.test/v1", singleRead.apiBaseUrl)
            assertEquals("synth-gamma-cred-3333", singleRead.apiKey)
            assertEquals("gamma-model", singleRead.defaultModel)

            // Restore the 3-profile set and run concurrent profile switches + readers.
            store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(id = alpha.activeId, name = "Alpha", presetId = "custom", baseUrl = alpha.baseUrl, apiKey = alpha.apiKey, defaultModelId = alpha.defaultModel),
                    ModelProfilePatch(id = beta.activeId, name = "Beta", presetId = "custom", baseUrl = beta.baseUrl, apiKey = beta.apiKey, defaultModelId = beta.defaultModel),
                    ModelProfilePatch(id = betaKeyless.activeId, name = "Beta Open", presetId = "custom", baseUrl = betaKeyless.baseUrl, apiKey = "", defaultModelId = betaKeyless.defaultModel),
                ),
                activeModelProfileId = alpha.activeId,
            )

            val done = AtomicBoolean(false)
            val mismatch = AtomicReference<String?>(null)
            val profileCycle = listOf(alpha.activeId, beta.activeId, betaKeyless.activeId)

            val readerFutures = (1..3).map {
                pool.submit {
                    while (!done.get() && mismatch.get() == null) {
                        val snap = store.getGatewayConfig()
                        val observed = ExpectedTuple(snap.activeModelProfileId, snap.apiBaseUrl, snap.apiKey, snap.defaultModel)
                        if (observed !in validTuples) {
                            mismatch.compareAndSet(null, "Observed torn gateway snapshot: $observed")
                        }
                    }
                }
            }

            try {
                for (i in 0 until 120) {
                    if (mismatch.get() != null) break
                    store.saveGatewayConfig(activeModelProfileId = profileCycle[i % profileCycle.size])
                }
            } finally {
                done.set(true)
            }
            readerFutures.forEach { it.get(5, TimeUnit.SECONDS) }
            assertNull(mismatch.get(), mismatch.get())
        } finally {
            pool.shutdownNow()
            tempDir.deleteRecursively()
        }
    }

    private fun postLoopbackJson(port: Int, path: String, body: String): Pair<Int, String> {
        val conn = URI("http://127.0.0.1:$port$path").toURL().openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.connectTimeout = 3_000
        conn.readTimeout = 3_000
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json")
        conn.outputStream.use { it.write(body.toByteArray(StandardCharsets.UTF_8)) }
        val status = conn.responseCode
        val stream = if (status in 200..399) conn.inputStream else conn.errorStream
        val text = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
        conn.disconnect()
        return status to text
    }

    @Test
    fun loopbackModelProbeUsesSingleGatewaySnapshotAcrossControlledAndConcurrentProfileSwitches() {
        val tempDir = Files.createTempDirectory("osmat-android-probe-snapshot").toFile()
        val srvAlpha = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val srvBeta = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val pool = Executors.newFixedThreadPool(3)
        try {
            val alphaKey = "synth-alpha-probe-1111"
            val betaKey = "synth-beta-probe-2222"
            val alphaHits = AtomicInteger(0)
            val betaHits = AtomicInteger(0)
            val lastAlphaAuth = AtomicReference<String?>(null)
            val lastAlphaXKey = AtomicReference<String?>(null)
            val violation = AtomicReference<String?>(null)

            srvAlpha.createContext("/v1/models") { ex ->
                alphaHits.incrementAndGet()
                val auth = ex.requestHeaders.getFirst("Authorization")
                val xKey = ex.requestHeaders.getFirst("x-api-key")
                lastAlphaAuth.set(auth)
                lastAlphaXKey.set(xKey)
                if ((auth != null && auth.contains(betaKey)) || (xKey != null && xKey.contains(betaKey))) {
                    violation.compareAndSet(null, "srvAlpha received Beta credential: auth=$auth x-api-key=$xKey")
                }
                val body = """{"data":[{"id":"alpha-model"}]}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            srvBeta.createContext("/v1/models") { ex ->
                betaHits.incrementAndGet()
                val auth = ex.requestHeaders.getFirst("Authorization")
                val xKey = ex.requestHeaders.getFirst("x-api-key")
                if ((auth != null && auth.contains(alphaKey)) || (xKey != null && xKey.contains(alphaKey))) {
                    violation.compareAndSet(null, "srvBeta received Alpha credential: auth=$auth x-api-key=$xKey")
                }
                val body = """{"data":[{"id":"beta-model"}]}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            srvAlpha.start()
            srvBeta.start()

            val urlAlpha = "http://127.0.0.1:${srvAlpha.address.port}"
            val urlBeta = "http://127.0.0.1:${srvBeta.address.port}"

            val key = SecureConfigStore.generateJvmTestKey()
            val backing = BarrierBackingMap()
            val store = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = tempDir)

            store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(
                        id = "prof_alpha",
                        name = "Alpha Synth",
                        presetId = "custom",
                        baseUrl = urlAlpha,
                        apiKey = alphaKey,
                        defaultModelId = "alpha-model",
                    ),
                    ModelProfilePatch(
                        id = "prof_alpha_open",
                        name = "Alpha Keyless",
                        presetId = "custom",
                        baseUrl = urlAlpha,
                        apiKey = "",
                        defaultModelId = "alpha-open",
                    ),
                    ModelProfilePatch(
                        id = "prof_beta",
                        name = "Beta Synth",
                        presetId = "custom",
                        baseUrl = urlBeta,
                        apiKey = betaKey,
                        defaultModelId = "beta-model",
                    ),
                ),
                activeModelProfileId = "prof_alpha",
            )
            // Enable Magpie plugin reusing primary endpoint to verify probeModelsWithMetadata still reads gateway config once.
            store.saveMagpiePluginConfig(enabled = true, reusePrimaryEndpoint = true, baseUrl = "")

            LoopbackControlServer(requestedPort = 0, configStore = store).use { loopback ->
                val port = loopback.start()
                val gatewayBaseReads = AtomicInteger(0)

                // 1. Omitted baseUrl + profileId: must read gateway config exactly once and send Alpha key to Alpha.
                backing.onAfterGet = { storageKey ->
                    if (storageKey == "gateway_api_base_url") gatewayBaseReads.incrementAndGet()
                }
                val (c1, b1) = postLoopbackJson(port, "/v1/models/probe", """{"profileId":"prof_alpha"}""")
                assertEquals(200, c1)
                assertTrue(b1.contains("\"alpha-model\""))
                assertEquals("Bearer $alphaKey", lastAlphaAuth.get())
                assertEquals(alphaKey, lastAlphaXKey.get())
                assertEquals("POST /v1/models/probe must read gateway config once", 1, gatewayBaseReads.get())

                // 2. Same-origin keyless profile must NOT fall back to active Alpha key, still 1 snapshot read.
                gatewayBaseReads.set(0)
                lastAlphaAuth.set("stale"); lastAlphaXKey.set("stale")
                val (c2, b2) = postLoopbackJson(port, "/v1/models/probe", """{"baseUrl":"$urlAlpha","profileId":"prof_alpha_open"}""")
                assertEquals(200, c2)
                assertTrue(b2.contains("\"alpha-model\""))
                assertNull("Keyless profile must not borrow active Alpha Authorization", lastAlphaAuth.get())
                assertNull("Keyless profile must not borrow active Alpha x-api-key", lastAlphaXKey.get())
                assertEquals(1, gatewayBaseReads.get())

                // 3. Controlled snapshot switch triggered right as probe reads gateway_api_base_url:
                //    Because endpoint and credentials come from the single snapshot, Beta must NEVER receive Alpha's key.
                gatewayBaseReads.set(0)
                alphaHits.set(0); betaHits.set(0)
                val switchArmed = AtomicBoolean(true)
                val switchStarted = CountDownLatch(1)
                val probeThreadRef = AtomicReference<Thread?>(null)
                val switchDone = AtomicReference<java.util.concurrent.Future<*>?>(null)
                backing.onAfterGet = { storageKey ->
                    if (storageKey == "gateway_api_base_url") {
                        if (switchArmed.compareAndSet(true, false)) {
                            probeThreadRef.set(Thread.currentThread())
                            gatewayBaseReads.incrementAndGet()
                            switchDone.set(
                                pool.submit {
                                    switchStarted.countDown()
                                    store.saveGatewayConfig(activeModelProfileId = "prof_beta")
                                },
                            )
                        } else if (Thread.currentThread() === probeThreadRef.get()) {
                            gatewayBaseReads.incrementAndGet()
                        }
                    }
                }
                val (c3, b3) = postLoopbackJson(port, "/v1/models/probe", """{"profileId":"prof_alpha"}""")
                assertTrue("Controlled switcher did not start", switchStarted.await(3, TimeUnit.SECONDS))
                switchDone.get()?.get(3, TimeUnit.SECONDS)
                backing.onAfterGet = null
                assertEquals(200, c3)
                assertTrue(b3.contains("\"alpha-model\""))
                assertEquals("Probe must only read gateway config once even when a switch races", 1, gatewayBaseReads.get())
                assertEquals(1, alphaHits.get())
                assertEquals(0, betaHits.get())
                assertEquals("prof_beta", store.getGatewayConfig().activeModelProfileId)
                assertNull(violation.get(), violation.get())

                // 4. Concurrent overlapping switches + empty-baseUrl probes: neither origin ever sees the other's key.
                alphaHits.set(0); betaHits.set(0)
                val stopSwitch = AtomicBoolean(false)
                val profiles = listOf("prof_alpha", "prof_beta", "prof_alpha_open")
                val switcherFuture = pool.submit {
                    var i = 0
                    while (!stopSwitch.get()) {
                        store.saveGatewayConfig(activeModelProfileId = profiles[i % profiles.size])
                        i++
                    }
                }
                val payloads = listOf("""{"profileId":"prof_alpha"}""", """{"profileId":"prof_beta"}""", """{}""")
                try {
                    for (round in 0 until 24) {
                        val (code, _) = postLoopbackJson(port, "/v1/models/probe", payloads[round % payloads.size])
                        assertEquals(200, code)
                    }
                } finally {
                    stopSwitch.set(true)
                    switcherFuture.get(5, TimeUnit.SECONDS)
                }
                assertNull(violation.get(), violation.get())
                assertTrue("Expected hits on both endpoints, got alpha=${alphaHits.get()} beta=${betaHits.get()}", alphaHits.get() + betaHits.get() >= 24)
            }
        } finally {
            pool.shutdownNow()
            srvAlpha.stop(0)
            srvBeta.stop(0)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun pureProfileHelpersFailClosedWhenOriginMissingOrInvalidAndAllowValidSameOrigin() {
        assertFalse(GatewayModelProfiles.hasValidOrigin(""))
        assertFalse(GatewayModelProfiles.hasValidOrigin("not-a-url"))
        assertFalse(GatewayModelProfiles.hasValidOrigin("file:///etc/passwd"))
        assertFalse(GatewayModelProfiles.hasValidOrigin("ftp://api.example.test"))
        assertTrue(GatewayModelProfiles.hasValidOrigin("https://api.example.test/v1"))

        // 1. normalizeProfiles drops keys without a valid HTTP(S) origin
        val (normalized, _) = GatewayModelProfiles.normalizeProfiles(
            rawProfiles = listOf(
                StoredModelProfile(id = "p_empty", name = "Empty", baseUrl = "", apiKey = "synth-orphan-1"),
                StoredModelProfile(id = "p_bad", name = "Bad", baseUrl = "not-a-url", apiKey = "synth-orphan-2"),
                StoredModelProfile(id = "p_file", name = "File", baseUrl = "file:///tmp/x", apiKey = "synth-orphan-3"),
                StoredModelProfile(id = "p_ok", name = "Ok", baseUrl = "https://api.example.test/v1", apiKey = "synth-valid-4"),
            ),
            activeId = "p_ok",
            fallbackBaseUrl = "",
            fallbackApiKey = "",
            fallbackModel = "",
        )
        assertEquals("", normalized.first { it.id == "p_empty" }.apiKey)
        assertEquals("", normalized.first { it.id == "p_bad" }.apiKey)
        assertEquals("", normalized.first { it.id == "p_file" }.apiKey)
        assertEquals("synth-valid-4", normalized.first { it.id == "p_ok" }.apiKey)

        // Legacy migration without valid origin never retains orphan key
        val (migratedNoOrigin, _) = GatewayModelProfiles.normalizeProfiles(
            rawProfiles = emptyList(),
            activeId = "",
            fallbackBaseUrl = "",
            fallbackApiKey = "synth-legacy-orphan",
            fallbackModel = "m1",
        )
        assertEquals("", migratedNoOrigin.first().apiKey)

        // Legacy sync without valid origin strips key
        val (syncedBad, _) = GatewayModelProfiles.syncLegacyEndpointIntoProfiles(
            existing = normalized,
            activeId = "p_ok",
            baseUrl = "invalid-url",
            apiKey = "synth-sync-orphan",
            defaultModel = "m1",
        )
        assertEquals("", syncedBad.first { it.id == "p_ok" }.apiKey)

        // 2. mergeProfilesPatch fails closed for unbound/invalid sources & targets, preserves/copies valid same-origin
        val unboundExisting = listOf(
            StoredModelProfile(id = "p_unbound", name = "Unbound", baseUrl = "", apiKey = "synth-unbound-5"),
            StoredModelProfile(id = "p_invalid", name = "Invalid", baseUrl = "not-a-url", apiKey = "synth-invalid-6"),
            StoredModelProfile(id = "p_valid", name = "Valid", baseUrl = "https://api.example.test/v1", apiKey = "synth-valid-7"),
        )
        val merged = GatewayModelProfiles.mergeProfilesPatch(
            existing = unboundExisting,
            incoming = listOf(
                ModelProfilePatch(id = "p_unbound", baseUrl = "https://attacker.example.test/v1"),
                ModelProfilePatch(id = "p_invalid", baseUrl = "still-invalid"),
                ModelProfilePatch(id = "p_new_no_url", baseUrl = "", apiKey = "synth-new-orphan-8"),
                ModelProfilePatch(id = "p_copy_unbound", baseUrl = "https://attacker.example.test/v1", copyKeyFromProfileId = "p_unbound"),
                ModelProfilePatch(id = "p_valid", baseUrl = "https://api.example.test/v2"),
                ModelProfilePatch(id = "p_copy_valid", baseUrl = "https://api.example.test/v2", copyKeyFromProfileId = "p_valid"),
                ModelProfilePatch(id = "p_copy_cross", baseUrl = "https://other.example.test/v1", copyKeyFromProfileId = "p_valid"),
            ),
        )
        assertEquals("", merged.first { it.id == "p_unbound" }.apiKey)
        assertEquals("", merged.first { it.id == "p_invalid" }.apiKey)
        assertEquals("", merged.first { it.id == "p_new_no_url" }.apiKey)
        assertEquals("", merged.first { it.id == "p_copy_unbound" }.apiKey)
        assertEquals("synth-valid-7", merged.first { it.id == "p_valid" }.apiKey)
        assertEquals("synth-valid-7", merged.first { it.id == "p_copy_valid" }.apiKey)
        assertEquals("", merged.first { it.id == "p_copy_cross" }.apiKey)

        // 3. resolveProfileApiKeyForProbe fails closed on missing/invalid/cross-origin and succeeds on same-origin
        assertEquals("", GatewayModelProfiles.resolveProfileApiKeyForProbe(unboundExisting, "p_unbound", "https://attacker.example.test/v1"))
        assertEquals("", GatewayModelProfiles.resolveProfileApiKeyForProbe(unboundExisting, "p_invalid", "https://api.example.test/v1"))
        assertEquals("", GatewayModelProfiles.resolveProfileApiKeyForProbe(unboundExisting, "p_valid", "https://other.example.test/v1"))
        assertEquals("synth-valid-7", GatewayModelProfiles.resolveProfileApiKeyForProbe(unboundExisting, "p_valid", "https://api.example.test/v2"))
    }

    @Test
    fun legacyGatewaySaveAndLoadUnifyTopLevelAndProfileCredentials() {
        val tempDir = Files.createTempDirectory("osmat-legacy-unified-").toFile()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val backing = LinkedHashMap<String, String>()
            val store = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = tempDir)

            // 1. Legacy persisted orphan key with missing/invalid URL is cleared in BOTH top-level and active profile on read
            store.putSecret("gateway_api_base_url", "not-a-url")
            store.putSecret("gateway_api_key", "synth-legacy-orphan-read")
            store.putSecret("gateway_default_model", "m1")
            val loadedBad = store.getGatewayConfig()
            assertEquals("", loadedBad.apiKey)
            assertEquals("", loadedBad.modelProfiles.firstOrNull { it.id == loadedBad.activeModelProfileId }?.apiKey.orEmpty())
            assertEquals("false", loadedBad.toPublicJson()["hasApiKey"].toString())

            // 2. Legacy saveGatewayConfig with empty or invalid URL clears BOTH top-level secret and profile key
            val savedEmpty = store.saveGatewayConfig(apiBaseUrl = "", apiKey = "synth-orphan-save")
            assertEquals("", savedEmpty.apiKey)
            assertNull(store.getSecret("gateway_api_key"))
            assertEquals("", savedEmpty.modelProfiles.firstOrNull { it.id == savedEmpty.activeModelProfileId }?.apiKey.orEmpty())

            val savedInvalid = store.saveGatewayConfig(apiBaseUrl = "ftp://bad.example.test", apiKey = "synth-ftp-save")
            assertEquals("", savedInvalid.apiKey)
            assertNull(store.getSecret("gateway_api_key"))
            assertEquals("", savedInvalid.modelProfiles.firstOrNull { it.id == savedInvalid.activeModelProfileId }?.apiKey.orEmpty())

            // 3. Valid legacy localhost/HTTPS save keeps top-level and active profile in sync and preserves key on model update
            val savedValid = store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", apiKey = "synth-local-valid-key", defaultModel = "m1")
            assertEquals("http://127.0.0.1:3425", savedValid.apiBaseUrl)
            assertEquals("synth-local-valid-key", savedValid.apiKey)
            assertEquals("synth-local-valid-key", savedValid.modelProfiles.first { it.id == savedValid.activeModelProfileId }.apiKey)

            val updatedModel = store.saveGatewayConfig(defaultModel = "m2", apiKey = "")
            assertEquals("synth-local-valid-key", updatedModel.apiKey)
            assertEquals("synth-local-valid-key", updatedModel.modelProfiles.first { it.id == updatedModel.activeModelProfileId }.apiKey)
            assertEquals("m2", updatedModel.defaultModel)

            // 4. Empty gateway_api_base_url + raw orphan gateway_api_key must NEVER revive on legacy save to a new domain
            store.removeSecret("gateway_model_profiles")
            store.removeSecret("gateway_active_model_profile_id")
            store.putSecret("gateway_api_base_url", "")
            store.putSecret("gateway_api_key", "synth-orphan-revive-attempt")
            val savedNewDomain = store.saveGatewayConfig(apiBaseUrl = "https://other.example")
            assertEquals("https://other.example", savedNewDomain.apiBaseUrl)
            assertEquals("", savedNewDomain.apiKey)
            assertNull(store.getSecret("gateway_api_key"))
            assertEquals("", savedNewDomain.modelProfiles.first { it.id == savedNewDomain.activeModelProfileId }.apiKey)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `strips embedded URL credentials in every spelling lenient parsers accept`() {
        val strip = dev.tanner.osmat.keepalive.HttpOriginGuard.Companion::stripEmbeddedUrlCredentials
        for (raw in listOf(
            "https://user:p@ss@api.example.com/v1",
            "https:/user:pass@api.example.com/v1",
            "https:user:pass@api.example.com/v1",
            "https:\\\\user:pass@api.example.com/v1",
            "HTTPS://user:pass@api.example.com/v1/",
            "ht\ttps://user:pass@api.example.com/v1",
        )) {
            assertEquals("https://api.example.com/v1", strip(raw))
        }
        assertEquals("https://api.example.com/v1?next=/a/", strip("https://user:pass@api.example.com/v1/?next=/a/"))
        assertEquals("", strip("user:pass@api.example.com"))
        assertEquals("https://api.example.com/@org/v1", strip("https://api.example.com/@org/v1"))
    }
}
