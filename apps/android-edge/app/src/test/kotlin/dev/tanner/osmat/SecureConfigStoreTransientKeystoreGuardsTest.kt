package dev.tanner.osmat

import android.content.SharedPreferences
import dev.tanner.osmat.security.AndroidMasterKeySupport
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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

            // Gateway keys (put legacy flag + 4 present gateway keys = 5 calls) succeed; next call reads magpie_plugin_reuse_primary.
            var failOnMagpieRead = true
            val calls = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = {
                    val call = calls.incrementAndGet()
                    if (failOnMagpieRead && call == 6) throw ProviderException("keystore daemon down") else key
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
    fun saveAgentHubConfig_midSaveEncryptionFailurePreservesCredentialsAndCommitsAtomically() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-agenthub-atomic").toFile()
        try {
            val recordedBatches = ArrayList<Map<String, String?>>()
            var failOnSecondKey = false
            val keyCalls = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = {
                    if (failOnSecondKey && keyCalls.incrementAndGet() == 2) {
                        throw ProviderException("mid-batch keystore failure")
                    }
                    key
                },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
                batchWriter = { entries ->
                    recordedBatches.add(LinkedHashMap(entries))
                    for ((k, v) in entries) {
                        if (v == null) backingMap.remove(k) else backingMap[k] = v
                    }
                },
            )

            store.saveAgentHubConfig(
                baseUrl = "https://hub-a.example.com",
                token = "tok-origin-a",
                cfClientId = "cf-id-a",
                cfClientSecret = "cf-sec-a",
            )
            assertEquals("Initial save must flush in one batch", 1, recordedBatches.size)
            val before = backingMap.toMap()

            // Cache is warm so requireReadable does not hit keyProvider; failure happens mid-encryption
            // after AgentHubConfigSupport.save has staged removals of old credentials.
            failOnSecondKey = true
            try {
                store.saveAgentHubConfig(
                    baseUrl = "https://hub-b.example.com",
                    token = "tok-origin-b",
                    cfClientId = "cf-id-b",
                    cfClientSecret = "cf-sec-b",
                )
                fail("Expected mid-batch ProviderException to abort saveAgentHubConfig")
            } catch (_: ProviderException) {
            }
            assertEquals("Aborted batch must not invoke batchWriter", 1, recordedBatches.size)
            assertEquals("Aborted batch must leave backingMap intact", before, backingMap)
            val intact = store.getAgentHubConfig()
            assertEquals("https://hub-a.example.com", intact.baseUrl)
            assertEquals("tok-origin-a", intact.token)
            assertEquals("cf-id-a", intact.cfClientId)
            assertEquals("cf-sec-a", intact.cfClientSecret)

            // Retry commits URL, token, CF credentials, and cookie removal in a single batch.
            failOnSecondKey = false
            val switched = store.saveAgentHubConfig(
                baseUrl = "https://hub-b.example.com",
                token = "tok-origin-b",
                cfClientId = "cf-id-b",
                cfClientSecret = "cf-sec-b",
            )
            assertEquals(2, recordedBatches.size)
            val commit = recordedBatches.last()
            assertTrue(commit.containsKey("agenthub_base_url") && commit["agenthub_base_url"] != null)
            assertTrue(commit.containsKey("agenthub_token") && commit["agenthub_token"] != null)
            assertTrue(commit.containsKey("agenthub_cookie") && commit["agenthub_cookie"] == null)
            assertEquals("https://hub-b.example.com", switched.baseUrl)
            assertEquals("tok-origin-b", switched.token)
            assertEquals("cf-id-b", switched.cfClientId)
            assertEquals("cf-sec-b", switched.cfClientSecret)
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun saveMagpieAndGatewayConfig_stageRemovalsAndCommitAtomicallyWithoutWipingOnFailure() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-magpie-gateway-atomic").toFile()
        try {
            val recordedBatches = ArrayList<Map<String, String?>>()
            var failOnEncryptCall = -1
            val keyCalls = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = {
                    val c = keyCalls.incrementAndGet()
                    if (failOnEncryptCall > 0 && c == failOnEncryptCall) {
                        throw ProviderException("mid-batch keystore failure")
                    }
                    key
                },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
                batchWriter = { entries ->
                    recordedBatches.add(LinkedHashMap(entries))
                    for ((k, v) in entries) {
                        if (v == null) backingMap.remove(k) else backingMap[k] = v
                    }
                },
            )

            store.saveGatewayConfig(apiBaseUrl = "https://primary-a.example.com", apiKey = "sk-primary-a")
            store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = true,
                apiKey = "mk-primary-a",
                pinnedAccount = "acct-a",
            )
            assertEquals("https://primary-a.example.com", store.getMagpiePluginConfig().credentialOrigin)
            val beforeFailedGateway = backingMap.toMap()
            val batchesBeforeFail = recordedBatches.size

            // Mid-batch Keystore failure during primary origin switch must preserve both gateway and Magpie creds.
            keyCalls.set(0)
            failOnEncryptCall = 2
            try {
                store.saveGatewayConfig(apiBaseUrl = "https://primary-b.example.com", apiKey = "sk-primary-b")
                fail("Expected mid-batch ProviderException to abort saveGatewayConfig")
            } catch (_: ProviderException) {
            }
            assertEquals(batchesBeforeFail, recordedBatches.size)
            assertEquals(beforeFailedGateway, backingMap)
            assertEquals("https://primary-a.example.com", store.getGatewayConfig().apiBaseUrl)
            assertEquals("sk-primary-a", store.getGatewayConfig().apiKey)
            assertEquals("mk-primary-a", store.getMagpiePluginConfig().apiKey)

            // Retry commits gateway + Magpie origin-change cleanup in a single batch.
            failOnEncryptCall = -1
            val switchedGateway = store.saveGatewayConfig(apiBaseUrl = "https://primary-b.example.com", apiKey = "sk-primary-b")
            assertEquals(batchesBeforeFail + 1, recordedBatches.size)
            assertEquals("https://primary-b.example.com", switchedGateway.apiBaseUrl)
            assertEquals("sk-primary-b", switchedGateway.apiKey)
            assertFalse(store.getMagpiePluginConfig().reusePrimaryEndpoint)
            assertEquals("", store.getMagpiePluginConfig().apiKey)

            // Switching Magpie to a custom origin with a replacement key computes hasStoredCreds from staged values.
            val batchesBeforeMagpie = recordedBatches.size
            val withNewKey = store.saveMagpiePluginConfig(
                reusePrimaryEndpoint = false,
                baseUrl = "https://magpie-c.example.com",
                apiKey = "mk-custom-c",
            )
            assertEquals(batchesBeforeMagpie + 1, recordedBatches.size)
            assertEquals("https://magpie-c.example.com", withNewKey.credentialOrigin)
            assertEquals("mk-custom-c", withNewKey.apiKey)

            // Switching Magpie to another origin with no replacement creds removes credentialOrigin in the same batch.
            val clearedOrigin = store.saveMagpiePluginConfig(baseUrl = "https://magpie-d.example.com")
            assertEquals(batchesBeforeMagpie + 2, recordedBatches.size)
            assertEquals("", clearedOrigin.apiKey)
            assertEquals("", clearedOrigin.credentialOrigin)
            assertNull(backingMap["magpie_plugin_credential_origin"])
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun commitFailure_throwsIOExceptionAndLeavesCacheAndBackingStoreUnchanged() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-commit-false").toFile()
        try {
            // 1. Direct SharedPreferences batch helper: commit() == false throws IOException and never calls apply().
            val editorCalls = ArrayList<String>()
            val visible = mutableMapOf("k2" to "previous", "untouched" to "kept")
            val pending = mutableMapOf<String, String?>()
            lateinit var editorProxy: SharedPreferences.Editor
            editorProxy = Proxy.newProxyInstance(
                SharedPreferences.Editor::class.java.classLoader,
                arrayOf(SharedPreferences.Editor::class.java),
            ) { _, method, args ->
                when (method.name) {
                    "putString" -> {
                        editorCalls.add("put:${args[0]}")
                        pending[args[0] as String] = args[1] as String
                        editorProxy
                    }
                    "remove" -> {
                        editorCalls.add("remove:${args[0]}")
                        pending[args[0] as String] = null
                        editorProxy
                    }
                    "commit" -> {
                        for ((keyName, value) in pending) {
                            if (value == null) visible.remove(keyName) else visible[keyName] = value
                        }
                        pending.clear()
                        val success = "commit" in editorCalls
                        editorCalls.add("commit")
                        success
                    }
                    "apply" -> throw AssertionError("Must use synchronous commit(), not async apply()")
                    else -> editorProxy
                }
            } as SharedPreferences.Editor
            val prefsProxy = Proxy.newProxyInstance(
                SharedPreferences::class.java.classLoader,
                arrayOf(SharedPreferences::class.java),
            ) { _, method, args ->
                when (method.name) {
                    "edit" -> editorProxy
                    "getString" -> visible[args[0] as String]
                    else -> null
                }
            } as SharedPreferences

            try {
                AndroidMasterKeySupport.commitSharedPreferencesBatch(
                    prefsProxy,
                    linkedMapOf("k1" to "v1:cipher", "k2" to null),
                )
                fail("Expected IOException when SharedPreferences.Editor.commit() returns false")
            } catch (_: IOException) {
            }
            assertEquals(mapOf("k2" to "previous", "untouched" to "kept"), visible)
            assertEquals(listOf("put:k1", "remove:k2", "commit", "remove:k1", "put:k2", "commit"), editorCalls)

            // 2. SecureConfigStore leaves backingMap and in-memory cache unchanged when batchWriter throws IOException.
            var failCommit = false
            val keyLookups = AtomicInteger(0)
            val store = SecureConfigStore(
                keyProvider = {
                    keyLookups.incrementAndGet()
                    key
                },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
                batchWriter = { entries ->
                    if (failCommit) throw IOException("simulated SharedPreferences commit() == false")
                    for ((k, v) in entries) {
                        if (v == null) backingMap.remove(k) else backingMap[k] = v
                    }
                },
            )

            store.saveAgentHubConfig(baseUrl = "https://hub-a.example.com", token = "tok-a")
            val before = backingMap.toMap()
            val lookupsAfterSeed = keyLookups.get()
            assertEquals("tok-a", store.getSecret("agenthub_token"))
            assertEquals("Seeded value should be served from cache", lookupsAfterSeed, keyLookups.get())

            failCommit = true
            try {
                store.saveAgentHubConfig(baseUrl = "https://hub-b.example.com", token = "tok-b")
                fail("Expected IOException when batch commit fails")
            } catch (_: IOException) {
            }
            assertEquals(before, backingMap)
            val lookupsAfterFailedSave = keyLookups.get()
            assertEquals("https://hub-a.example.com", store.getSecret("agenthub_base_url"))
            assertEquals("tok-a", store.getSecret("agenthub_token"))
            assertEquals("Failed commit must keep prior cache entries intact", lookupsAfterFailedSave, keyLookups.get())

            try {
                store.removeSecret("agenthub_token")
                fail("Expected IOException when removeSecret commit fails")
            } catch (_: IOException) {
            }
            assertEquals(before, backingMap)
            assertEquals("tok-a", store.getSecret("agenthub_token"))
            assertEquals("Failed remove must keep prior cache entry intact", lookupsAfterFailedSave, keyLookups.get())
        } finally {
            storageDir.deleteRecursively()
        }
    }
}
