package dev.tanner.osmat

import android.security.keystore.KeyPermanentlyInvalidatedException
import dev.tanner.osmat.security.AndroidMasterKeySupport
import dev.tanner.osmat.security.ModelProfilePatch
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.nio.file.Files
import java.security.InvalidKeyException
import java.security.KeyStoreException
import java.security.ProviderException
import java.security.UnrecoverableKeyException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec

/**
 * Isolated JVM unit tests for Android master key recovery and corrupt secret envelope eviction
 * in [SecureConfigStore] and [AndroidMasterKeySupport].
 *
 * Author: Tanner
 */
class SecureConfigStoreKeystoreRecoveryTest {

    @Test
    fun masterKeyCache_cachesHealthyKeyAndResetsOnRegeneration() {
        val key1 = SecureConfigStore.generateJvmTestKey()
        val key2 = SecureConfigStore.generateJvmTestKey()
        val loads = AtomicInteger(0)
        val deletes = AtomicInteger(0)
        val generates = AtomicInteger(0)

        val cache = AndroidMasterKeySupport.MasterKeyCache(
            loadExisting = {
                loads.incrementAndGet()
                key1
            },
            deleteEntry = {
                deletes.incrementAndGet()
                throw KeyStoreException("corrupt alias metadata")
            },
            generateNew = {
                if (generates.incrementAndGet() == 1) key2 else throw ProviderException("keystore daemon down")
            },
        )

        assertSame(key1, cache.getOrCreate())
        assertSame(key1, cache.getOrCreate())
        assertEquals("Healthy key should be served from cache without repeated Keystore lookups", 1, loads.get())

        // Reset tolerates deleteEntry failure, generates fresh key, and caches it
        assertSame(key2, cache.resetAndRegenerate())
        assertEquals(1, deletes.get())
        assertEquals(1, generates.get())
        assertSame(key2, cache.getOrCreate())
        assertEquals(1, loads.get())

        // Second reset fails fast when generation fails and leaves cache cleared
        try {
            cache.resetAndRegenerate()
            fail("Expected ProviderException when key generation fails")
        } catch (expected: ProviderException) {
            assertEquals("keystore daemon down", expected.message)
        }
        assertSame(key1, cache.getOrCreate())
        assertEquals("Cleared cache must attempt Keystore load again after failed reset", 2, loads.get())
    }

    @Test
    fun keyLookupFailure_recoversOnceForGetGatewayConfigAndSaveGatewayConfig() {
        val freshKey = SecureConfigStore.generateJvmTestKey()
        val backingMap = linkedMapOf("gateway_api_key" to "v1:stale:ciphertext")
        val storageDir = Files.createTempDirectory("osmat-keystore-lookup").toFile()
        try {
            var activeKey: SecretKey? = null
            val resetCount = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = {
                    activeKey ?: throw KeyPermanentlyInvalidatedException()
                },
                keyResetter = {
                    resetCount.incrementAndGet()
                    activeKey = freshKey
                    freshKey
                },
                backingMap = backingMap,
                storageDir = storageDir,
            )

            // Startup read triggers putSecret(KEY_LEGACY_DEFAULT_CLEANED, "true"), which recovers once
            val cfg = store.getGatewayConfig()
            assertEquals(1, resetCount.get())
            assertEquals("", cfg.apiKey)
            assertEquals("true", store.getSecret("legacy_default_cleaned_v23"))
            assertFalse("Undecryptable legacy entry must be cleared on reset", backingMap.containsKey("gateway_api_key"))

            // Subsequent settings save succeeds without another reset
            val saved = store.saveGatewayConfig(
                apiBaseUrl = "https://api.example.com/v1",
                apiKey = "sk-recovered-1234567890",
                defaultModel = "gpt-5",
            )
            assertEquals(1, resetCount.get())
            assertEquals("https://api.example.com/v1", saved.apiBaseUrl)
            assertEquals("sk-recovered-1234567890", saved.apiKey)
            assertEquals("gpt-5", saved.defaultModel)
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun ambiguousKeystoreFailures_propagateWithoutResettingKeyOrClearingSecrets() {
        val key = SecureConfigStore.generateJvmTestKey()
        val failures = listOf(
            UnrecoverableKeyException("Failed to obtain information about key"),
            InvalidKeyException("keystore busy"),
            KeyStoreException("keystore daemon restarting"),
            ProviderException("keystore daemon down"),
        )
        for (failure in failures) {
            val backingMap = LinkedHashMap<String, String>()
            val storageDir = Files.createTempDirectory("osmat-keystore-transient").toFile()
            try {
                var outage: Exception? = null
                val resets = AtomicInteger(0)
                val store = SecureConfigStore(
                    keyProvider = { outage?.let { throw it } ?: key },
                    keyResetter = { resets.incrementAndGet(); SecureConfigStore.generateJvmTestKey() },
                    backingMap = backingMap,
                    storageDir = storageDir,
                )
                store.putSecret("gateway_api_key", "sk-existing")
                val before = backingMap.toMap()

                outage = failure
                try {
                    store.putSecret("other", "value")
                    fail("Expected ${failure.javaClass.simpleName} to propagate")
                } catch (actual: Exception) {
                    assertSame(failure, actual)
                }
                assertEquals(0, resets.get())
                assertEquals(before, backingMap)

                outage = null
                store.putSecret("other", "value")
                assertEquals("sk-existing", store.getSecret("gateway_api_key"))
            } finally {
                storageDir.deleteRecursively()
            }
        }
    }

    @Test
    fun profileSave_abortsWhenSavedProfilesAreTemporarilyUnreadable() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-profile-transient").toFile()
        try {
            val patch = ModelProfilePatch(id = "p1", name = "Main", baseUrl = "https://api.example.com")
            SecureConfigStore(keyProvider = { key }, keyResetter = null, backingMap = backingMap, storageDir = storageDir)
                .saveGatewayConfig(modelProfiles = listOf(patch.copy(apiKey = "sk-existing")), activeModelProfileId = "p1")

            // A restarted app has a cold cache: the first Keystore call (reading profiles in requireReadable) fails before any write.
            val calls = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = { if (calls.incrementAndGet() == 1) throw ProviderException("keystore daemon down") else key },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
            )
            val renamed = listOf(patch.copy(name = "Renamed"))
            try {
                store.saveGatewayConfig(modelProfiles = renamed, activeModelProfileId = "p1")
                fail("Expected the save to abort while saved profiles are unreadable")
            } catch (_: IllegalStateException) {
            }

            val saved = store.saveGatewayConfig(modelProfiles = renamed, activeModelProfileId = "p1")
            assertEquals("Renamed", saved.modelProfiles.single().name)
            assertEquals("sk-existing", saved.modelProfiles.single().apiKey)
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun encryptionKeyInvalidation_recoversWithSingleRetryAndPreservesSessions() {
        val initialKey = SecureConfigStore.generateJvmTestKey()
        val freshKey = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-keystore-invalidated").toFile()
        try {
            var currentKey: SecretKey? = initialKey
            val resetCount = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = { currentKey ?: throw KeyPermanentlyInvalidatedException() },
                keyResetter = {
                    resetCount.incrementAndGet()
                    currentKey = freshKey
                    freshKey
                },
                backingMap = backingMap,
                storageDir = storageDir,
            )

            // Populate encrypted secret (both backingMap and secretCache) and a local session file
            store.putSecret("old_token", "tok_before_invalidation")
            assertEquals("tok_before_invalidation", store.getSecret("old_token"))
            store.appendSessionTurn("sess-keep", "gpt-5", "hello", "world")

            currentKey = null
            store.putSecret("gateway_api_key", "sk-after-recovery")

            assertEquals("Encryption failure must trigger exactly one key reset", 1, resetCount.get())
            assertNull("Stale cached secret must be evicted on reset", store.getSecret("old_token"))
            assertFalse("Stale preference must be cleared on reset", backingMap.containsKey("old_token"))
            assertEquals("sk-after-recovery", store.getSecret("gateway_api_key"))
            assertNotNull("Local session files in storageDir must remain intact", store.getSession("sess-keep"))
            assertEquals(2, store.getSession("sess-keep")?.messages?.size)
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun secretStorage_handlesKeyPermanentlyInvalidatedAndFailsFastWhenRetryOrResetFails() {
        val freshKey = SecureConfigStore.generateJvmTestKey()
        val attempts = AtomicInteger(0)
        val resets = AtomicInteger(0)
        val map = LinkedHashMap<String, String>()

        val storage = AndroidMasterKeySupport.SecretStorage(
            keyProvider = { SecureConfigStore.generateJvmTestKey() },
            keyResetter = {
                resets.incrementAndGet()
                freshKey
            },
            reader = { map[it] },
            batchWriter = { entries -> for ((k, v) in entries) if (v == null) map.remove(k) else map[k] = v },
            clearStore = { map.clear() },
            encrypt = { k, plain, key ->
                if (attempts.incrementAndGet() == 1) {
                    throw KeyPermanentlyInvalidatedException()
                }
                assertSame(freshKey, key)
                SecureConfigStore.encryptValue(plain, key, aad = "${SecureConfigStore.OSMAT_PACKAGE}:$k")
            },
            decrypt = { k, raw, key ->
                SecureConfigStore.decryptValue(raw, key, aad = "${SecureConfigStore.OSMAT_PACKAGE}:$k")
            },
        )
        storage.put("k", "ok")
        assertEquals("ok", storage.get("k"))
        assertEquals(2, attempts.get())
        assertEquals(1, resets.get())

        // Fail fast when regeneration itself throws (must not clear store)
        val failedRegenAttempts = AtomicInteger(0)
        val cleared = AtomicInteger(0)
        val failingRegen = AndroidMasterKeySupport.SecretStorage(
            keyProvider = { throw KeyPermanentlyInvalidatedException() },
            keyResetter = { throw ProviderException("hardware keystore unavailable") },
            reader = { null },
            batchWriter = { _ -> },
            clearStore = { cleared.incrementAndGet() },
            encrypt = { _, _, _ ->
                failedRegenAttempts.incrementAndGet()
                ""
            },
            decrypt = { _, _, _ -> "" },
        )
        try {
            failingRegen.put("k", "v")
            fail("Expected ProviderException from failed regeneration")
        } catch (expected: ProviderException) {
            assertEquals("hardware keystore unavailable", expected.message)
        }
        assertEquals(0, failedRegenAttempts.get())
        assertEquals(0, cleared.get())

        // Fail fast when the single retry throws (never loop)
        val retryAttempts = AtomicInteger(0)
        val retryResets = AtomicInteger(0)
        val failingRetry = AndroidMasterKeySupport.SecretStorage(
            keyProvider = { freshKey },
            keyResetter = {
                retryResets.incrementAndGet()
                freshKey
            },
            reader = { null },
            batchWriter = { _ -> },
            clearStore = {},
            encrypt = { _, _, _ ->
                retryAttempts.incrementAndGet()
                throw KeyPermanentlyInvalidatedException()
            },
            decrypt = { _, _, _ -> "" },
        )
        try {
            failingRetry.put("k", "v")
            fail("Expected KeyPermanentlyInvalidatedException when single retry fails")
        } catch (_: KeyPermanentlyInvalidatedException) {
        }
        assertEquals("Must attempt initial call plus exactly one retry", 2, retryAttempts.get())
        assertEquals("Must reset key at most once", 1, retryResets.get())
    }

    @Test
    fun staleCorruptReadInterleavedWithConcurrentSave_preservesValidNewSecret() {
        val currentKey = SecureConfigStore.generateJvmTestKey()
        val wrongKey = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-stale-read-race").toFile()
        val executor = Executors.newSingleThreadExecutor()
        try {
            val readerThreadRef = AtomicReference<Thread?>(null)
            var readEnteredDecrypt = CountDownLatch(1)
            var allowDecryptToProceed = CountDownLatch(1)

            val store = SecureConfigStore(
                keyProvider = {
                    if (Thread.currentThread() === readerThreadRef.get()) {
                        readEnteredDecrypt.countDown()
                        assertTrue("Timed out waiting for concurrent write", allowDecryptToProceed.await(5, TimeUnit.SECONDS))
                    }
                    currentKey
                },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
            )

            // Case 1: Stale AEADBadTagException read interleaved with saveGatewayConfig()
            backingMap["gateway_api_key"] = SecureConfigStore.encryptValue(
                plaintext = "stale-secret",
                key = wrongKey,
                aad = "${SecureConfigStore.OSMAT_PACKAGE}:gateway_api_key",
            )
            val aeadReadFuture = executor.submit<String?> {
                readerThreadRef.set(Thread.currentThread())
                store.getSecret("gateway_api_key")
            }
            assertTrue("Reader must reach decrypt barrier", readEnteredDecrypt.await(5, TimeUnit.SECONDS))
            val saved = store.saveGatewayConfig(apiBaseUrl = "https://gateway.example", apiKey = "sk-fresh-concurrent-123456")
            assertEquals("sk-fresh-concurrent-123456", saved.apiKey)
            allowDecryptToProceed.countDown()

            assertNull("Stale corrupt read returns null", aeadReadFuture.get(5, TimeUnit.SECONDS))
            assertEquals("Concurrent valid save must not be evicted by stale AEAD failure", "sk-fresh-concurrent-123456", store.getSecret("gateway_api_key"))
            assertEquals("sk-fresh-concurrent-123456", store.getGatewayConfig().apiKey)

            // Case 2: Stale IllegalArgumentException (malformed envelope) read interleaved with putSecret()
            readEnteredDecrypt = CountDownLatch(1)
            allowDecryptToProceed = CountDownLatch(1)
            backingMap["malformed_race_key"] = "v1::malformed"
            val malformedReadFuture = executor.submit<String?> {
                readerThreadRef.set(Thread.currentThread())
                store.getSecret("malformed_race_key")
            }
            assertTrue("Reader must reach decrypt barrier for malformed case", readEnteredDecrypt.await(5, TimeUnit.SECONDS))
            store.putSecret("malformed_race_key", "fresh-after-malformed")
            allowDecryptToProceed.countDown()

            assertNull("Stale malformed read returns null", malformedReadFuture.get(5, TimeUnit.SECONDS))
            assertEquals("Concurrent valid save must not be evicted by stale malformed read", "fresh-after-malformed", store.getSecret("malformed_race_key"))
        } finally {
            executor.shutdownNow()
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun concurrentPutSecret_duringMasterKeyInvalidation_coalescesRecoveryAndPreservesBothWrites() {
        val brokenKey: SecretKey = SecretKeySpec(byteArrayOf(1, 2, 3), "AES")
        val freshKey = SecureConfigStore.generateJvmTestKey()
        val backingMap = linkedMapOf("stale_key" to "v1:stale:data")
        val storageDir = Files.createTempDirectory("osmat-concurrent-recovery").toFile()
        val executor = Executors.newFixedThreadPool(2)
        try {
            val activeKey = AtomicReference<SecretKey>(brokenKey)
            val resetCount = AtomicInteger(0)
            val bothSawBrokenKey = CyclicBarrier(2)

            val store = SecureConfigStore(
                keyProvider = {
                    val key = activeKey.get()
                    if (key === brokenKey) {
                        bothSawBrokenKey.await(5, TimeUnit.SECONDS)
                        throw KeyPermanentlyInvalidatedException()
                    }
                    key
                },
                keyResetter = {
                    resetCount.incrementAndGet()
                    activeKey.set(freshKey)
                    freshKey
                },
                backingMap = backingMap,
                storageDir = storageDir,
            )

            val f1 = executor.submit { store.putSecret("key_a", "val_a") }
            val f2 = executor.submit { store.putSecret("key_b", "val_b") }
            f1.get(5, TimeUnit.SECONDS)
            f2.get(5, TimeUnit.SECONDS)

            assertEquals("Concurrent recoveries must coalesce into a single reset", 1, resetCount.get())
            assertFalse("Stale pre-recovery entry must be cleared", backingMap.containsKey("stale_key"))
            assertEquals("val_a", store.getSecret("key_a"))
            assertEquals("val_b", store.getSecret("key_b"))
        } finally {
            executor.shutdownNow()
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun inFlightPutWithStaleKey_racingConcurrentRecovery_reencryptsUnderFreshKeyAndPreservesBoth() {
        val oldKey = SecureConfigStore.generateJvmTestKey()
        val freshKey = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-inflight-stale-put").toFile()
        val executor = Executors.newFixedThreadPool(2)
        try {
            val threadARef = AtomicReference<Thread?>(null)
            val threadAInKeyProvider = CountDownLatch(1)
            val recoveryCompleted = CountDownLatch(1)
            val resetCount = AtomicInteger(0)
            val recovered = AtomicReference<SecretKey?>(null)

            val store = SecureConfigStore(
                keyProvider = {
                    val current = recovered.get()
                    if (current != null) return@SecureConfigStore current
                    if (Thread.currentThread() === threadARef.get()) {
                        threadAInKeyProvider.countDown()
                        assertTrue("Timed out waiting for concurrent recovery", recoveryCompleted.await(5, TimeUnit.SECONDS))
                        oldKey
                    } else {
                        throw KeyPermanentlyInvalidatedException()
                    }
                },
                keyResetter = {
                    resetCount.incrementAndGet()
                    recovered.set(freshKey)
                    freshKey
                },
                backingMap = backingMap,
                storageDir = storageDir,
            )

            val f1 = executor.submit {
                threadARef.set(Thread.currentThread())
                store.putSecret("key_a", "val_a")
            }
            assertTrue("Thread A must capture pre-recovery epoch", threadAInKeyProvider.await(5, TimeUnit.SECONDS))

            val f2 = executor.submit {
                store.putSecret("key_b", "val_b")
                recoveryCompleted.countDown()
            }
            f2.get(5, TimeUnit.SECONDS)
            f1.get(5, TimeUnit.SECONDS)

            assertEquals(1, resetCount.get())
            assertEquals("val_b", store.getSecret("key_b"))
            assertEquals("val_a", store.getSecret("key_a"))
            // Verify key_a ciphertext in backingMap is actually encrypted with freshKey, not oldKey
            val rawA = backingMap["key_a"]
            assertNotNull(rawA)
            assertEquals(
                "val_a",
                SecureConfigStore.decryptValue(rawA!!, freshKey, aad = "${SecureConfigStore.OSMAT_PACKAGE}:key_a"),
            )
        } finally {
            executor.shutdownNow()
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun getSecret_evictsCorruptCiphertextAndMalformedEnvelopesFromStorageAndCache() {
        val currentKey = SecureConfigStore.generateJvmTestKey()
        val otherKey = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val keyLookups = AtomicInteger(0)
        val storageDir = Files.createTempDirectory("osmat-evict-corrupt").toFile()
        try {
            val store = SecureConfigStore(
                keyProvider = {
                    keyLookups.incrementAndGet()
                    currentKey
                },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
            )

            // 1. Healthy write + zero-IPC secretCache hit + v1 envelope format preserved
            store.putSecret("healthy_key", "secret-value")
            val sealed = backingMap["healthy_key"]
            assertNotNull(sealed)
            assertTrue("Envelope must keep v1 format", sealed!!.startsWith("v1:"))
            val lookupsAfterPut = keyLookups.get()
            assertEquals("secret-value", store.getSecret("healthy_key"))
            assertEquals("Cached read must not call keyProvider", lookupsAfterPut, keyLookups.get())

            // 2. AEADBadTagException (ciphertext encrypted with another key) evicts backing entry and cache
            val wrongKeyEnvelope = SecureConfigStore.encryptValue(
                plaintext = "stale-value",
                key = otherKey,
                aad = "${SecureConfigStore.OSMAT_PACKAGE}:healthy_key",
            )
            backingMap["healthy_key"] = wrongKeyEnvelope
            assertNull(store.getSecret("healthy_key"))
            assertFalse("AEADBadTagException must evict backing entry", backingMap.containsKey("healthy_key"))

            // Subsequent read sees absent entry without invoking keyProvider again
            val lookupsAfterEvict = keyLookups.get()
            assertNull(store.getSecret("healthy_key"))
            assertEquals(lookupsAfterEvict, keyLookups.get())

            // 3. Malformed envelopes (IllegalArgumentException) evict backing entry
            val malformedCases = listOf(
                "not-an-envelope",
                "v2:abc:def",
                "v1::YWJj",
                "v1:!!!bad-base64!!!:YWJj",
            )
            malformedCases.forEachIndexed { idx, bad ->
                val k = "malformed_$idx"
                backingMap[k] = bad
                assertNull("Malformed envelope '$bad' must return null", store.getSecret(k))
                assertFalse("Malformed envelope '$bad' must be evicted", backingMap.containsKey(k))
            }
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun saveAgentHubConfig_recoversOnceFromPermanentKeyInvalidationAndPreservesSessions() {
        val freshKey = SecureConfigStore.generateJvmTestKey()
        val backingMap = linkedMapOf(
            "agenthub_base_url" to "v1:stale:hub",
            "agenthub_token" to "v1:stale:tok",
        )
        val storageDir = Files.createTempDirectory("osmat-agenthub-recovery").toFile()
        try {
            var activeKey: SecretKey? = null
            val resetCount = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = { activeKey ?: throw KeyPermanentlyInvalidatedException() },
                keyResetter = {
                    resetCount.incrementAndGet()
                    activeKey = freshKey
                    freshKey
                },
                backingMap = backingMap,
                storageDir = storageDir,
            )
            store.appendSessionTurn("sess-hub-keep", "gpt-5", "hi", "there")

            val saved = store.saveAgentHubConfig(
                baseUrl = "https://hub.example.com",
                token = "tok-recovered",
                cfClientId = "cf-id",
                cfClientSecret = "cf-secret",
            )
            assertEquals(1, resetCount.get())
            assertEquals("https://hub.example.com", saved.baseUrl)
            assertEquals("tok-recovered", saved.token)
            assertEquals("cf-id", saved.cfClientId)
            assertEquals("cf-secret", saved.cfClientSecret)
            assertNotNull("Local session files in storageDir must remain intact", store.getSession("sess-hub-keep"))
            assertEquals(2, store.getSession("sess-hub-keep")?.messages?.size)

            // Failed keyResetter during read leaves stored entries untouched so requireReadable aborts safely
            val failingMap = linkedMapOf("agenthub_base_url" to "v1:stale:hub")
            val failingStore = SecureConfigStore(
                keyProvider = { throw KeyPermanentlyInvalidatedException() },
                keyResetter = { throw ProviderException("hardware keystore unavailable") },
                backingMap = failingMap,
                storageDir = storageDir,
            )
            try {
                failingStore.saveAgentHubConfig(baseUrl = "https://hub-new.example.com")
                fail("Expected IllegalStateException when keyResetter fails during read recovery")
            } catch (_: IllegalStateException) {
            }
            assertEquals("v1:stale:hub", failingMap["agenthub_base_url"])
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun saveMagpiePluginConfig_recoversOnceFromPermanentKeyInvalidationAndPreservesSessions() {
        val freshKey = SecureConfigStore.generateJvmTestKey()
        val backingMap = linkedMapOf(
            "gateway_api_base_url" to "v1:stale:primary",
            "magpie_plugin_api_key" to "v1:stale:magpie",
        )
        val storageDir = Files.createTempDirectory("osmat-magpie-recovery").toFile()
        try {
            var activeKey: SecretKey? = null
            val resetCount = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = { activeKey ?: throw KeyPermanentlyInvalidatedException() },
                keyResetter = {
                    resetCount.incrementAndGet()
                    activeKey = freshKey
                    freshKey
                },
                backingMap = backingMap,
                storageDir = storageDir,
            )
            store.appendSessionTurn("sess-magpie-keep", "gpt-5", "ping", "pong")

            val saved = store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = false,
                baseUrl = "https://magpie.example.com",
                apiKey = "mk-recovered",
                pinnedAccount = "acct-recovered",
            )
            assertEquals(1, resetCount.get())
            assertTrue(saved.enabled)
            assertFalse(saved.reusePrimaryEndpoint)
            assertEquals("https://magpie.example.com", saved.baseUrl)
            assertEquals("mk-recovered", saved.apiKey)
            assertEquals("acct-recovered", saved.pinnedAccount)
            assertFalse("Stale undecryptable primary entry must be cleared on reset", backingMap.containsKey("gateway_api_base_url"))
            assertNotNull("Local session files in storageDir must remain intact", store.getSession("sess-magpie-keep"))
            assertEquals(2, store.getSession("sess-magpie-keep")?.messages?.size)
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun commitBatch_midSavePermanentKeyInvalidation_recoversOnceAndPreservesV1EnvelopeCompatibility() {
        val initialKey = SecureConfigStore.generateJvmTestKey()
        val freshKey = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        // Seed legacy v1: envelopes written with initialKey and standard "$OSMAT_PACKAGE:$k" AAD.
        backingMap["agenthub_base_url"] = SecureConfigStore.encryptValue(
            "https://hub-old.example.com",
            initialKey,
            aad = "${SecureConfigStore.OSMAT_PACKAGE}:agenthub_base_url",
        )
        backingMap["agenthub_token"] = SecureConfigStore.encryptValue(
            "tok-legacy-v1",
            initialKey,
            aad = "${SecureConfigStore.OSMAT_PACKAGE}:agenthub_token",
        )
        val storageDir = Files.createTempDirectory("osmat-batch-recovery").toFile()
        try {
            val writeBatches = ArrayList<Map<String, String?>>()
            var activeKey: SecretKey = initialKey
            val encryptCalls = AtomicInteger(0)
            val resetCount = AtomicInteger(0)
            var failSecondEncrypt = false

            val store = SecureConfigStore(
                keyProvider = {
                    if (failSecondEncrypt && encryptCalls.incrementAndGet() == 2) {
                        throw KeyPermanentlyInvalidatedException()
                    }
                    activeKey
                },
                keyResetter = {
                    resetCount.incrementAndGet()
                    failSecondEncrypt = false
                    activeKey = freshKey
                    freshKey
                },
                backingMap = backingMap,
                storageDir = storageDir,
                batchWriter = { entries ->
                    writeBatches.add(LinkedHashMap(entries))
                    for ((k, v) in entries) if (v == null) backingMap.remove(k) else backingMap[k] = v
                },
            )

            // Warm cache from pre-existing v1: envelopes.
            val before = store.getAgentHubConfig()
            assertEquals("https://hub-old.example.com", before.baseUrl)
            assertEquals("tok-legacy-v1", before.token)

            // Trigger permanent key invalidation mid-batch (on the 2nd secret encryption).
            failSecondEncrypt = true
            val saved = store.saveAgentHubConfig(
                baseUrl = "https://hub-new.example.com",
                token = "tok-new-v1",
                cfClientId = "cf-id-new",
                cfClientSecret = "cf-sec-new",
            )
            assertEquals("Permanent invalidation mid-batch must reset key once", 1, resetCount.get())
            assertEquals("Recovered batch must flush in one atomic write", 1, writeBatches.size)
            assertEquals("https://hub-new.example.com", saved.baseUrl)
            assertEquals("tok-new-v1", saved.token)
            assertEquals("cf-id-new", saved.cfClientId)
            assertEquals("cf-sec-new", saved.cfClientSecret)

            // Verify every persisted entry uses backward-compatible v1: envelope format with freshKey.
            val rawUrl = backingMap["agenthub_base_url"]
            val rawTok = backingMap["agenthub_token"]
            assertNotNull(rawUrl)
            assertNotNull(rawTok)
            assertTrue(rawUrl!!.startsWith("v1:"))
            assertTrue(rawTok!!.startsWith("v1:"))
            assertEquals(
                "https://hub-new.example.com",
                SecureConfigStore.decryptValue(rawUrl, freshKey, aad = "${SecureConfigStore.OSMAT_PACKAGE}:agenthub_base_url"),
            )
            assertEquals(
                "tok-new-v1",
                SecureConfigStore.decryptValue(rawTok, freshKey, aad = "${SecureConfigStore.OSMAT_PACKAGE}:agenthub_token"),
            )
        } finally {
            storageDir.deleteRecursively()
        }
    }
}
