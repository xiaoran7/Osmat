package dev.tanner.osmat

import android.security.keystore.KeyPermanentlyInvalidatedException
import dev.tanner.osmat.security.AndroidMasterKeySupport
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
import java.util.concurrent.atomic.AtomicInteger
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
                    activeKey ?: throw UnrecoverableKeyException("master key lost after backup restore")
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
    fun encryptionKeyInvalidation_recoversWithSingleRetryAndPreservesSessions() {
        val initialKey = SecureConfigStore.generateJvmTestKey()
        val brokenKey: SecretKey = SecretKeySpec(byteArrayOf(1, 2, 3), "AES")
        val freshKey = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-keystore-invalidated").toFile()
        try {
            var currentKey: SecretKey = initialKey
            val resetCount = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = { currentKey },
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

            // Simulate cached Android master key becoming invalid during Cipher.init(ENCRYPT_MODE)
            currentKey = brokenKey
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
    fun runWithRecovery_handlesKeyPermanentlyInvalidatedAndFailsFastWhenRetryOrResetFails() {
        val freshKey = SecureConfigStore.generateJvmTestKey()
        val attempts = AtomicInteger(0)
        val resets = AtomicInteger(0)

        val result = AndroidMasterKeySupport.runWithRecovery(
            keyProvider = { SecureConfigStore.generateJvmTestKey() },
            recoverKey = {
                resets.incrementAndGet()
                freshKey
            },
            onReset = {},
        ) { key ->
            if (attempts.incrementAndGet() == 1) {
                throw KeyPermanentlyInvalidatedException()
            }
            assertSame(freshKey, key)
            "ok"
        }
        assertEquals("ok", result)
        assertEquals(2, attempts.get())
        assertEquals(1, resets.get())

        // Fail fast when regeneration itself throws
        val failedRegenAttempts = AtomicInteger(0)
        try {
            AndroidMasterKeySupport.runWithRecovery(
                keyProvider = { throw KeyStoreException("keystore corrupted") },
                recoverKey = { throw ProviderException("hardware keystore unavailable") },
                onReset = { fail("onReset must not run when regeneration fails") },
            ) {
                failedRegenAttempts.incrementAndGet()
            }
            fail("Expected ProviderException from failed regeneration")
        } catch (expected: ProviderException) {
            assertEquals("hardware keystore unavailable", expected.message)
        }
        assertEquals(0, failedRegenAttempts.get())

        // Fail fast when the single retry throws (never loop)
        val retryAttempts = AtomicInteger(0)
        val retryResets = AtomicInteger(0)
        try {
            AndroidMasterKeySupport.runWithRecovery(
                keyProvider = { freshKey },
                recoverKey = {
                    retryResets.incrementAndGet()
                    freshKey
                },
                onReset = {},
            ) {
                retryAttempts.incrementAndGet()
                throw InvalidKeyException("still invalid")
            }
            fail("Expected InvalidKeyException when single retry fails")
        } catch (expected: InvalidKeyException) {
            assertEquals("still invalid", expected.message)
        }
        assertEquals("Must attempt initial call plus exactly one retry", 2, retryAttempts.get())
        assertEquals("Must reset key at most once", 1, retryResets.get())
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
}
