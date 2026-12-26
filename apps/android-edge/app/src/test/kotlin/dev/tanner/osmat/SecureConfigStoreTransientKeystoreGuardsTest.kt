package dev.tanner.osmat

import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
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
}
