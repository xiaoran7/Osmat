package dev.tanner.osmat

import dev.tanner.osmat.security.ModelProfilePatch
import dev.tanner.osmat.security.SecureConfigStore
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
import java.nio.file.Files
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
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
}
