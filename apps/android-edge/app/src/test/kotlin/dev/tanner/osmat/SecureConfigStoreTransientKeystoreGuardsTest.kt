package dev.tanner.osmat

import android.content.SharedPreferences
import dev.tanner.osmat.security.AndroidMasterKeySupport
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.IOException
import java.lang.reflect.Proxy
import java.nio.file.Files
import java.security.ProviderException
import java.util.concurrent.atomic.AtomicInteger

/**
 * Isolated JVM regression tests ensuring transient Android Keystore outages abort config writes
 * cleanly without leaking or wiping credentials, and do not crash or delete keys on cold reads.
 *
 * Author: Tanner
 */
class SecureConfigStoreTransientKeystoreGuardsTest {

    @Test
    fun saveAgentHubConfig_abortsAndPreservesCredentialsWhenKeystoreIsTransientlyUnavailable() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-agenthub-transient").toFile()
        try {
            SecureConfigStore(keyProvider = { key }, keyResetter = null, backingMap = backingMap, storageDir = storageDir)
                .saveAgentHubConfig(
                    baseUrl = "https://hub-a.example.com",
                    token = "tok-origin-a",
                    cfClientId = "cf-id-a",
                    cfClientSecret = "cf-sec-a",
                )
            val before = backingMap.toMap()

            var outage = true
            val store = SecureConfigStore(
                keyProvider = { if (outage) throw ProviderException("keystore daemon down") else key },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
            )

            try {
                store.saveAgentHubConfig(baseUrl = "https://hub-b.example.com")
                fail("Expected saveAgentHubConfig to abort when AgentHub keys are transiently unreadable")
            } catch (_: IllegalStateException) {
            }
            assertEquals("Failed AgentHub save must not mutate stored keys", before, backingMap)

            outage = false
            val preserved = store.getAgentHubConfig()
            assertEquals("https://hub-a.example.com", preserved.baseUrl)
            assertEquals("tok-origin-a", preserved.token)
            assertEquals("cf-id-a", preserved.cfClientId)
            assertEquals("cf-sec-a", preserved.cfClientSecret)

            // Retry after Keystore recovery runs origin-change cleanup cleanly.
            val switched = store.saveAgentHubConfig(baseUrl = "https://hub-b.example.com")
            assertEquals("https://hub-b.example.com", switched.baseUrl)
            assertEquals("", switched.token)
            assertEquals("", switched.cfClientId)
            assertEquals("", switched.cfClientSecret)
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun saveMagpiePluginConfig_abortsAndPreservesCredentialsWhenKeystoreIsTransientlyUnavailable() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-magpie-transient").toFile()
        try {
            val seedStore = SecureConfigStore(keyProvider = { key }, keyResetter = null, backingMap = backingMap, storageDir = storageDir)
            seedStore.saveGatewayConfig(apiBaseUrl = "https://primary.example.com", apiKey = "sk-primary")
            seedStore.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = false,
                baseUrl = "https://magpie.example.com",
                apiKey = "mk-secret",
                cfClientId = "cf-id-magpie",
                cfClientSecret = "cf-sec-magpie",
                pinnedAccount = "acct-1",
            )
            val before = backingMap.toMap()

            // Case 1: Full transient outage during unrelated pinnedAccount edit.
            var outage = true
            val store = SecureConfigStore(
                keyProvider = { if (outage) throw ProviderException("keystore daemon down") else key },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
            )
            try {
                store.saveMagpiePluginConfig(pinnedAccount = "acct-2")
                fail("Expected saveMagpiePluginConfig to abort when Magpie keys are transiently unreadable")
            } catch (_: IllegalStateException) {
            }
            assertEquals("Failed Magpie save must not wipe stored credentials", before, backingMap)

            // Case 2: Only primaryBaseUrl (first key in magpieKeys.allKeys()) fails transiently.
            val primaryFailCalls = AtomicInteger(0)
            val primaryFailStore = SecureConfigStore(
                keyProvider = {
                    if (primaryFailCalls.incrementAndGet() == 1) throw ProviderException("keystore daemon down") else key
                },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
            )
            try {
                primaryFailStore.saveMagpiePluginConfig(pinnedAccount = "acct-2")
                fail("Expected saveMagpiePluginConfig to abort when primaryBaseUrl is transiently unreadable")
            } catch (_: IllegalStateException) {
            }
            assertEquals("Primary URL read failure must not mutate Magpie keys", before, backingMap)

            // Recovery retry updates pinnedAccount while preserving stored credentials.
            outage = false
            val updated = store.saveMagpiePluginConfig(pinnedAccount = "acct-2")
            assertEquals("acct-2", updated.pinnedAccount)
            assertEquals("mk-secret", updated.apiKey)
            assertEquals("cf-id-magpie", updated.cfClientId)
            assertEquals("cf-sec-magpie", updated.cfClientSecret)
            assertEquals("https://magpie.example.com", updated.credentialOrigin)
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun saveGatewayConfig_abortsOriginChangeWhenMagpieKeysAreTransientlyUnreadable() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-gateway-magpie-transient").toFile()
        try {
            val seedStore = SecureConfigStore(keyProvider = { key }, keyResetter = null, backingMap = backingMap, storageDir = storageDir)
            seedStore.saveGatewayConfig(apiBaseUrl = "https://primary-a.example.com", apiKey = "sk-primary-a")
            seedStore.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = false,
                baseUrl = "https://magpie-custom.example.com",
                apiKey = "mk-custom",
                cfClientId = "cf-id-custom",
                cfClientSecret = "cf-sec-custom",
            )

            // 4 present gateway keys succeed; next call (5) reads magpie_plugin_reuse_primary.
            var failOnMagpieRead = true
            val calls = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = {
                    val call = calls.incrementAndGet()
                    if (failOnMagpieRead && call == 5) throw ProviderException("keystore daemon down") else key
                },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
            )
            try {
                store.saveGatewayConfig(apiBaseUrl = "https://primary-b.example.com")
                fail("Expected saveGatewayConfig to abort when Magpie origin-binding keys are transiently unreadable")
            } catch (_: IllegalStateException) {
            }

            failOnMagpieRead = false
            assertEquals("https://primary-a.example.com", store.getGatewayConfig().apiBaseUrl)
            val preservedMagpie = store.getMagpiePluginConfig()
            assertEquals("mk-custom", preservedMagpie.apiKey)
            assertEquals("cf-id-custom", preservedMagpie.cfClientId)
            assertEquals("cf-sec-custom", preservedMagpie.cfClientSecret)
            assertEquals("https://magpie-custom.example.com", preservedMagpie.credentialOrigin)

            // Retry succeeds and preserves custom-endpoint Magpie credentials.
            val switched = store.saveGatewayConfig(apiBaseUrl = "https://primary-b.example.com")
            assertEquals("https://primary-b.example.com", switched.apiBaseUrl)
            assertEquals("mk-custom", store.getMagpiePluginConfig().apiKey)
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun getGatewayConfig_handlesTransientKeystoreOutageWithoutCrashingOrDeletingLegacyKeys() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-get-gateway-transient").toFile()
        try {
            // Case 1: Full transient outage on cold read does not throw or reset key.
            val seedStore = SecureConfigStore(keyProvider = { key }, keyResetter = null, backingMap = backingMap, storageDir = storageDir)
            seedStore.saveGatewayConfig(apiBaseUrl = "https://api.example.com", apiKey = "sk-real-key", defaultModel = "gpt-5")
            val beforeOutage = backingMap.toMap()

            var outage = true
            val resets = AtomicInteger(0)
            val coldStore = SecureConfigStore(
                keyProvider = { if (outage) throw ProviderException("keystore daemon down") else key },
                keyResetter = { resets.incrementAndGet(); SecureConfigStore.generateJvmTestKey() },
                backingMap = backingMap,
                storageDir = storageDir,
            )
            val fallbackCfg = coldStore.getGatewayConfig()
            assertEquals(0, resets.get())
            assertEquals("", fallbackCfg.apiBaseUrl)
            assertEquals("", fallbackCfg.apiKey)
            assertEquals("Transient cold read must not mutate backing entries", beforeOutage, backingMap)

            outage = false
            val recoveredCfg = coldStore.getGatewayConfig()
            assertEquals("https://api.example.com", recoveredCfg.apiBaseUrl)
            assertEquals("sk-real-key", recoveredCfg.apiKey)
            assertEquals("gpt-5", recoveredCfg.defaultModel)

            // Case 2: Unreadable KEY_API_KEY must not cause legacy cleanup to delete KEY_API_BASE_URL or KEY_DEFAULT_MODEL.
            val legacyMap = LinkedHashMap<String, String>()
            val legacySeed = SecureConfigStore(keyProvider = { key }, keyResetter = null, backingMap = legacyMap, storageDir = storageDir)
            legacySeed.putSecret("gateway_api_base_url", "http://127.0.0.1:3425")
            legacySeed.putSecret("gateway_api_key", "sk-real-local-key")
            legacySeed.putSecret("gateway_default_model", "anthropic/claude-sonnet-4-5")

            // Call 1 reads KEY_API_BASE_URL (in requireReadable), call 2 reads KEY_API_KEY -> fail transiently.
            var failApiKey = true
            val legacyCalls = AtomicInteger(0)
            val legacyColdStore = SecureConfigStore(
                keyProvider = {
                    val call = legacyCalls.incrementAndGet()
                    if (failApiKey && call >= 2) throw ProviderException("keystore daemon down") else key
                },
                keyResetter = null,
                backingMap = legacyMap,
                storageDir = storageDir,
            )
            legacyColdStore.getGatewayConfig()
            assertTrue("KEY_API_BASE_URL must not be deleted when KEY_API_KEY is transiently unreadable", legacyMap.containsKey("gateway_api_base_url"))
            assertTrue("KEY_DEFAULT_MODEL must not be deleted when KEY_API_KEY is transiently unreadable", legacyMap.containsKey("gateway_default_model"))
            assertTrue("KEY_API_KEY must remain intact", legacyMap.containsKey("gateway_api_key"))

            failApiKey = false
            val afterRecovery = legacyColdStore.getGatewayConfig()
            assertEquals("http://127.0.0.1:3425", afterRecovery.apiBaseUrl)
            assertEquals("sk-real-local-key", afterRecovery.apiKey)
            assertEquals("anthropic/claude-sonnet-4-5", afterRecovery.defaultModel)

            // Case 3: Healthy store with genuine legacy residue (blank apiKey) still cleans up as expected.
            val residueMap = LinkedHashMap<String, String>()
            val residueStore = SecureConfigStore(keyProvider = { key }, keyResetter = null, backingMap = residueMap, storageDir = storageDir)
            residueStore.putSecret("gateway_api_base_url", "http://127.0.0.1:3425")
            residueStore.putSecret("gateway_default_model", "anthropic/claude-sonnet-4-5")
            val cleaned = residueStore.getGatewayConfig()
            assertEquals("", cleaned.apiBaseUrl)
            assertEquals("", cleaned.defaultModel)
            assertFalse(residueMap.containsKey("gateway_api_base_url"))
            assertFalse(residueMap.containsKey("gateway_default_model"))
            assertEquals("true", residueStore.getSecret("legacy_default_cleaned_v23"))
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun getGatewayConfig_leavesLegacyCleanupMarkerUnsetAfterTransientReadFailureSoHealthyRetryCleansResidue() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-legacy-flag-transient").toFile()
        try {
            val seedStore = SecureConfigStore(keyProvider = { key }, keyResetter = null, backingMap = backingMap, storageDir = storageDir)
            seedStore.putSecret("gateway_api_base_url", "http://127.0.0.1:3425")
            seedStore.putSecret("gateway_default_model", "anthropic/claude-sonnet-4-5")

            // Call 1 reads gateway_api_base_url inside requireReadable -> transient failure.
            // Later calls succeed, proving KEY_LEGACY_DEFAULT_CLEANED is not written when readableForLegacyCleanup is false.
            val calls = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = {
                    if (calls.incrementAndGet() == 1) throw ProviderException("keystore daemon down") else key
                },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
            )

            store.getGatewayConfig()
            assertFalse(
                "KEY_LEGACY_DEFAULT_CLEANED must remain unset after transient read failure",
                backingMap.containsKey("legacy_default_cleaned_v23"),
            )
            assertTrue(backingMap.containsKey("gateway_api_base_url"))
            assertTrue(backingMap.containsKey("gateway_default_model"))

            // Subsequent healthy getGatewayConfig cleans up legacy residue and persists the marker.
            val cleaned = store.getGatewayConfig()
            assertEquals("", cleaned.apiBaseUrl)
            assertEquals("", cleaned.defaultModel)
            assertFalse(backingMap.containsKey("gateway_api_base_url"))
            assertFalse(backingMap.containsKey("gateway_default_model"))
            assertEquals("true", store.getSecret("legacy_default_cleaned_v23"))
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun saveAgentHubConfig_midSaveEncryptionFailure_preservesPriorCredentialsAndCommitsInSingleBatch() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-agenthub-atomic").toFile()
        try {
            val batches = ArrayList<Map<String, String?>>()
            var failOnEncryptCall = 0
            val encryptCalls = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = {
                    val call = encryptCalls.incrementAndGet()
                    if (failOnEncryptCall > 0 && call == failOnEncryptCall) {
                        throw ProviderException("keystore busy mid-batch")
                    }
                    key
                },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
                batchWriter = { entries ->
                    batches.add(LinkedHashMap(entries))
                    for ((k, v) in entries) if (v == null) backingMap.remove(k) else backingMap[k] = v
                },
            )

            store.saveAgentHubConfig(
                baseUrl = "https://hub-a.example.com",
                token = "tok-origin-a",
                cfClientId = "cf-id-a",
                cfClientSecret = "cf-sec-a",
            )
            assertEquals("Initial AgentHub save must flush in a single batch", 1, batches.size)
            val before = backingMap.toMap()

            // Origin change stages removals for old secrets, then encrypts new URL + token + CF secrets.
            // Fail on the 2nd encryption (after URL succeeds, while encrypting replacement token).
            batches.clear()
            encryptCalls.set(0)
            failOnEncryptCall = 2
            try {
                store.saveAgentHubConfig(
                    baseUrl = "https://hub-b.example.com",
                    token = "tok-origin-b",
                    cfClientId = "cf-id-b",
                    cfClientSecret = "cf-sec-b",
                )
                fail("Expected transient Keystore failure mid-batch to propagate")
            } catch (_: ProviderException) {
            }
            assertEquals("Aborted batch must never invoke batchWriter", 0, batches.size)
            assertEquals("Prior credentials must stay intact in backingMap", before, backingMap)
            val intact = store.getAgentHubConfig()
            assertEquals("https://hub-a.example.com", intact.baseUrl)
            assertEquals("tok-origin-a", intact.token)
            assertEquals("cf-id-a", intact.cfClientId)
            assertEquals("cf-sec-a", intact.cfClientSecret)

            // Retry succeeds in a single atomic batch with URL and replacement credentials together.
            failOnEncryptCall = 0
            val updated = store.saveAgentHubConfig(
                baseUrl = "https://hub-b.example.com",
                token = "tok-origin-b",
                cfClientId = "cf-id-b",
                cfClientSecret = "cf-sec-b",
            )
            assertEquals("Successful origin-change save must flush in one batch", 1, batches.size)
            assertEquals("https://hub-b.example.com", updated.baseUrl)
            assertEquals("tok-origin-b", updated.token)
            assertEquals("cf-id-b", updated.cfClientId)
            assertEquals("cf-sec-b", updated.cfClientSecret)
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun saveMagpieAndGatewayConfig_midSaveEncryptionFailure_preservesPriorCredentialsAndCommitsAtomically() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-magpie-gateway-atomic").toFile()
        try {
            val batches = ArrayList<Map<String, String?>>()
            var failOnCall = 0
            val keyCalls = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = {
                    val call = keyCalls.incrementAndGet()
                    if (failOnCall > 0 && call == failOnCall) {
                        throw ProviderException("keystore busy mid-batch")
                    }
                    key
                },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
                batchWriter = { entries ->
                    batches.add(LinkedHashMap(entries))
                    for ((k, v) in entries) if (v == null) backingMap.remove(k) else backingMap[k] = v
                },
            )

            store.saveGatewayConfig(apiBaseUrl = "https://primary-a.example.com", apiKey = "sk-primary-a")
            assertEquals("saveGatewayConfig must flush in one batch", 1, batches.size)
            batches.clear()

            store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = true,
                apiKey = "mk-primary-a",
                cfClientId = "cf-id-a",
                cfClientSecret = "cf-sec-a",
                pinnedAccount = "acct-a",
            )
            assertEquals("saveMagpiePluginConfig must flush in one batch", 1, batches.size)
            assertEquals("https://primary-a.example.com", store.getMagpiePluginConfig().credentialOrigin)
            val beforeMagpieFail = backingMap.toMap()

            // Fail mid-save on Magpie origin change (after staging removals, during replacement encryption).
            batches.clear()
            keyCalls.set(0)
            failOnCall = 2
            try {
                store.saveMagpiePluginConfig(
                    reusePrimaryEndpoint = false,
                    baseUrl = "https://magpie-b.example.com",
                    apiKey = "mk-origin-b",
                    pinnedAccount = "acct-b",
                )
                fail("Expected transient Keystore failure mid-Magpie batch to propagate")
            } catch (_: ProviderException) {
            }
            assertEquals("Failed Magpie batch must not invoke batchWriter", 0, batches.size)
            assertEquals(beforeMagpieFail, backingMap)
            assertEquals("mk-primary-a", store.getMagpiePluginConfig().apiKey)
            assertEquals("https://primary-a.example.com", store.getMagpiePluginConfig().credentialOrigin)

            // Verify staged removal of all credentials clears credentialOrigin via staged batch::get.
            failOnCall = 0
            batches.clear()
            val cleared = store.saveMagpiePluginConfig(
                reusePrimaryEndpoint = false,
                baseUrl = "https://magpie-empty.example.com",
            )
            assertEquals(1, batches.size)
            assertEquals("", cleared.apiKey)
            assertEquals("", cleared.credentialOrigin)

            // Re-seed reusePrimaryEndpoint=true, then fail mid-save during saveGatewayConfig origin change.
            store.saveMagpiePluginConfig(reusePrimaryEndpoint = true, apiKey = "mk-rebound", pinnedAccount = "acct-rebound")
            val beforeGatewayFail = backingMap.toMap()
            batches.clear()
            keyCalls.set(0)
            failOnCall = 2
            try {
                store.saveGatewayConfig(apiBaseUrl = "https://primary-b.example.com", apiKey = "sk-primary-b")
                fail("Expected transient Keystore failure mid-gateway batch to propagate")
            } catch (_: ProviderException) {
            }
            assertEquals("Failed gateway batch must not invoke batchWriter", 0, batches.size)
            assertEquals(beforeGatewayFail, backingMap)
            assertEquals("https://primary-a.example.com", store.getGatewayConfig().apiBaseUrl)
            assertEquals("sk-primary-a", store.getGatewayConfig().apiKey)
            assertEquals("mk-rebound", store.getMagpiePluginConfig().apiKey)
            assertTrue(store.getMagpiePluginConfig().reusePrimaryEndpoint)
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun commitBatch_whenPersistenceCommitReturnsFalse_throwsIOExceptionAndLeavesCacheUnchanged() {
        val editCalls = AtomicInteger(0)
        val commitCalls = AtomicInteger(0)
        val applyCalls = AtomicInteger(0)
        val recordedOps = ArrayList<String>()
        val visible = mutableMapOf("agenthub_cookie" to "previous", "untouched" to "kept")
        val pending = mutableMapOf<String, String?>()
        var commitResult = false

        val editor = Proxy.newProxyInstance(
            SharedPreferences.Editor::class.java.classLoader,
            arrayOf(SharedPreferences.Editor::class.java),
        ) { proxy, method, args ->
            when (method.name) {
                "putString" -> {
                    recordedOps.add("put:${args[0]}=${args[1]}")
                    pending[args[0] as String] = args[1] as String
                    proxy
                }
                "remove" -> {
                    recordedOps.add("remove:${args[0]}")
                    pending[args[0] as String] = null
                    proxy
                }
                "commit" -> {
                    for ((keyName, value) in pending) {
                        if (value == null) visible.remove(keyName) else visible[keyName] = value
                    }
                    pending.clear()
                    commitCalls.incrementAndGet()
                    commitResult
                }
                "apply" -> {
                    applyCalls.incrementAndGet()
                    null
                }
                else -> proxy
            }
        } as SharedPreferences.Editor

        val prefs = Proxy.newProxyInstance(
            SharedPreferences::class.java.classLoader,
            arrayOf(SharedPreferences::class.java),
        ) { _, method, args ->
            if (method.name == "edit") {
                editCalls.incrementAndGet()
                editor
            } else if (method.name == "getString") {
                visible[args[0] as String]
            } else {
                null
            }
        } as SharedPreferences

        try {
            AndroidMasterKeySupport.commitPreferencesBatch(
                prefs,
                linkedMapOf("agenthub_base_url" to "v1:url", "agenthub_cookie" to null),
            )
            fail("Expected IOException when SharedPreferences.Editor.commit() returns false")
        } catch (failure: IOException) {
            assertTrue(failure.message.orEmpty().contains("rollback could not be confirmed"))
        }
        assertEquals(mapOf("agenthub_cookie" to "previous", "untouched" to "kept"), visible)
        assertEquals(2, editCalls.get())
        assertEquals(2, commitCalls.get())
        assertEquals(0, applyCalls.get())
        assertEquals(listOf("put:agenthub_base_url=v1:url", "remove:agenthub_cookie",
            "remove:agenthub_base_url", "put:agenthub_cookie=previous"), recordedOps)

        commitResult = true
        AndroidMasterKeySupport.commitPreferencesBatch(prefs, linkedMapOf("agenthub_token" to "v1:tok"))
        assertEquals(3, editCalls.get())
        assertEquals(3, commitCalls.get())
        assertEquals(0, applyCalls.get())

        // Part 2: Verify SecretStorage / SecureConfigStore leaves cache and backing store unchanged when batchWriter throws IOException.
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-commit-false").toFile()
        try {
            var failCommit = false
            val store = SecureConfigStore(
                keyProvider = { key },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
                batchWriter = { entries ->
                    if (failCommit) throw IOException("SharedPreferences.Editor.commit() returned false")
                    for ((k, v) in entries) if (v == null) backingMap.remove(k) else backingMap[k] = v
                },
            )
            store.saveAgentHubConfig(baseUrl = "https://hub-a.example.com", token = "tok-keep")
            val before = backingMap.toMap()

            failCommit = true
            try {
                store.saveAgentHubConfig(baseUrl = "https://hub-b.example.com", token = "tok-failed")
                fail("Expected IOException to propagate when commit fails")
            } catch (_: IOException) {
            }
            assertEquals(before, backingMap)
            val cached = store.getAgentHubConfig()
            assertEquals("https://hub-a.example.com", cached.baseUrl)
            assertEquals("tok-keep", cached.token)
        } finally {
            storageDir.deleteRecursively()
        }
    }
}
