package dev.tanner.osmat

import dev.tanner.osmat.security.AndroidKeyPoolRuntime
import dev.tanner.osmat.security.ApiKeyFailureInfo
import dev.tanner.osmat.security.GatewayModelProfiles
import dev.tanner.osmat.security.ModelApiKeyPatch
import dev.tanner.osmat.security.ModelProfilePatch
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.StoredModelApiKey
import dev.tanner.osmat.security.StoredModelProfile
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

/**
 * Unit tests for [AndroidKeyPoolRuntime] and [GatewayModelProfiles] / [SecureConfigStore] key-pool exposure.
 * Author: Tanner
 */
class AndroidKeyPoolRuntimeTest {
    @After
    fun tearDown() {
        AndroidKeyPoolRuntime.default.reset()
    }

    @Test
    fun rotatesRoundRobinIndependentlyPerProfileAndOrigin() {
        var now = 1_000L
        val runtime = AndroidKeyPoolRuntime(nowMs = { now })
        val keys = listOf("sk-k1-111111", "sk-k2-222222", "sk-k3-333333")
        val scopeA1 = AndroidKeyPoolRuntime.buildScopeKey("prof_a", "https://api.openai.com/v1")
        val scopeA2 = AndroidKeyPoolRuntime.buildScopeKey("prof_a", "https://proxy.example.com/v1")
        val scopeB1 = AndroidKeyPoolRuntime.buildScopeKey("prof_b", "https://api.openai.com/v1")

        assertEquals(listOf("sk-k1-111111", "sk-k2-222222", "sk-k3-333333"), runtime.selectCandidateKeys(scopeA1, keys))
        assertEquals(listOf("sk-k2-222222", "sk-k3-333333", "sk-k1-111111"), runtime.selectCandidateKeys(scopeA1, keys))
        // Different origin for same profile starts at cursor 0
        assertEquals(listOf("sk-k1-111111", "sk-k2-222222", "sk-k3-333333"), runtime.selectCandidateKeys(scopeA2, keys))
        // Different profile for same origin starts at cursor 0
        assertEquals(listOf("sk-k1-111111", "sk-k2-222222", "sk-k3-333333"), runtime.selectCandidateKeys(scopeB1, keys))
        // Original scope continues at cursor 2
        assertEquals(listOf("sk-k3-333333", "sk-k1-111111", "sk-k2-222222"), runtime.selectCandidateKeys(scopeA1, keys))
    }

    @Test
    fun enforcesMonotonicCooldownsAndRetryAfterClamping() {
        var now = 10_000L
        val runtime = AndroidKeyPoolRuntime(nowMs = { now })
        val scope = AndroidKeyPoolRuntime.buildScopeKey("prof_1", "https://api.openai.com/v1")
        val keys = listOf("sk-k1-111111", "sk-k2-222222", "sk-k3-333333")

        // Transient 429 without Retry-After -> 30s cooldown
        runtime.recordKeyFailure(scope, "sk-k1-111111", ApiKeyFailureInfo("sk-k1-111111", 429))
        assertTrue(runtime.isKeyCoolingDown(scope, "sk-k1-111111"))
        assertEquals(listOf("sk-k2-222222", "sk-k3-333333"), runtime.selectCandidateKeys(scope, keys))

        now += 29_999L
        assertTrue(runtime.isKeyCoolingDown(scope, "sk-k1-111111"))
        now += 1L
        assertFalse(runtime.isKeyCoolingDown(scope, "sk-k1-111111"))

        // Retry-After below minimum (500ms) -> clamped to 5s
        runtime.recordKeyFailure(scope, "sk-k1-111111", ApiKeyFailureInfo("sk-k1-111111", 429, retryAfterMs = 500L))
        now += 4_999L
        assertTrue(runtime.isKeyCoolingDown(scope, "sk-k1-111111"))
        now += 1L
        assertFalse(runtime.isKeyCoolingDown(scope, "sk-k1-111111"))

        // Retry-After above maximum (10m) -> clamped to 5m
        runtime.recordKeyFailure(scope, "sk-k2-222222", ApiKeyFailureInfo("sk-k2-222222", 429, retryAfterMs = 600_000L))
        now += 299_999L
        assertTrue(runtime.isKeyCoolingDown(scope, "sk-k2-222222"))
        now += 1L
        assertFalse(runtime.isKeyCoolingDown(scope, "sk-k2-222222"))

        // HTTP 401 and quota-exhausted 429 -> 5m cooldown
        runtime.recordKeyFailure(scope, "sk-k1-111111", ApiKeyFailureInfo("sk-k1-111111", 401))
        runtime.recordKeyFailure(scope, "sk-k3-333333", ApiKeyFailureInfo("sk-k3-333333", 429, retryAfterMs = 5_000L, quotaExhausted = true))
        now += 299_999L
        assertTrue(runtime.isKeyCoolingDown(scope, "sk-k1-111111"))
        assertTrue(runtime.isKeyCoolingDown(scope, "sk-k3-333333"))
        now += 1L
        assertFalse(runtime.isKeyCoolingDown(scope, "sk-k1-111111"))
        assertFalse(runtime.isKeyCoolingDown(scope, "sk-k3-333333"))
    }

    @Test
    fun fallsBackToEarliestExpiringKeyWhenAllKeysCoolingDown() {
        var now = 5_000L
        val runtime = AndroidKeyPoolRuntime(nowMs = { now })
        val scope = AndroidKeyPoolRuntime.buildScopeKey("prof_all", "https://api.openai.com/v1")
        val keys = listOf("sk-k1-111111", "sk-k2-222222", "sk-k3-333333")

        runtime.recordKeyFailure(scope, "sk-k1-111111", ApiKeyFailureInfo("sk-k1-111111", 401)) // +300s
        runtime.recordKeyFailure(scope, "sk-k2-222222", ApiKeyFailureInfo("sk-k2-222222", 429, retryAfterMs = 10_000L)) // +10s
        runtime.recordKeyFailure(scope, "sk-k3-333333", ApiKeyFailureInfo("sk-k3-333333", 429, retryAfterMs = 20_000L)) // +20s

        assertEquals(listOf("sk-k2-222222", "sk-k3-333333", "sk-k1-111111"), runtime.selectCandidateKeys(scope, keys))
    }

    @Test
    fun exposesEnabledPoolInGatewayModelProfilesAndResetsCooldownOnSecureConfigSave() {
        val dir = Files.createTempDirectory("osmat-keypool-store-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = dir)
            val saved = store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(
                        id = "prof_multi",
                        name = "OpenAI Pool",
                        baseUrl = "https://api.openai.com/v1",
                        defaultModelId = "gpt-4o",
                        apiKeys = listOf(
                            ModelApiKeyPatch(id = "k1", label = "One", key = "sk-pool-one-111111", enabled = true),
                            ModelApiKeyPatch(id = "k2", label = "Disabled", key = "sk-pool-off-000000", enabled = false),
                            ModelApiKeyPatch(id = "k3", label = "Two", key = "sk-pool-two-222222", enabled = true),
                        ),
                    ),
                ),
                activeModelProfileId = "prof_multi",
            )
            assertEquals("sk-pool-one-111111", saved.apiKey)
            assertEquals(listOf("sk-pool-one-111111", "sk-pool-two-222222"), saved.apiKeyPool)

            // Probe helper respects same-origin check
            assertEquals(
                listOf("sk-pool-one-111111", "sk-pool-two-222222"),
                GatewayModelProfiles.resolveProfileApiKeyPoolForProbe(saved.modelProfiles, "prof_multi", "https://api.openai.com/v1/models"),
            )
            assertEquals(
                emptyList<String>(),
                GatewayModelProfiles.resolveProfileApiKeyPoolForProbe(saved.modelProfiles, "prof_multi", "https://evil.example.com/v1/models"),
            )
            assertNull(GatewayModelProfiles.resolveProfileApiKeyPoolForProbe(saved.modelProfiles, null, "https://api.openai.com/v1/models"))

            // Mark k1 cooling down, then re-save profile -> cooldown must be cleared
            val scope = AndroidKeyPoolRuntime.buildScopeKey("prof_multi", "https://api.openai.com/v1")
            AndroidKeyPoolRuntime.default.recordKeyFailure(scope, "sk-pool-one-111111", ApiKeyFailureInfo("sk-pool-one-111111", 401))
            assertTrue(AndroidKeyPoolRuntime.default.isKeyCoolingDown(scope, "sk-pool-one-111111"))

            store.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(
                        id = "prof_multi",
                        baseUrl = "https://api.openai.com/v1",
                        apiKeys = listOf(
                            ModelApiKeyPatch(id = "k1", label = "One", enabled = true),
                            ModelApiKeyPatch(id = "k3", label = "Two", enabled = true),
                        ),
                    ),
                ),
                activeModelProfileId = "prof_multi",
            )
            assertFalse(AndroidKeyPoolRuntime.default.isKeyCoolingDown(scope, "sk-pool-one-111111"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun resolveProfileSaveAndNormalizeUnifiedEndpointPopulateApiKeyPool() {
        val existing = listOf(
            StoredModelProfile(
                id = "prof_1",
                name = "OpenAI",
                baseUrl = "https://api.openai.com/v1",
                apiKeys = listOf(
                    StoredModelApiKey(id = "k1", key = "sk-alpha-111111", enabled = true),
                    StoredModelApiKey(id = "k2", key = "sk-beta-222222", enabled = true),
                ),
            ),
        )
        val save = GatewayModelProfiles.resolveProfileSave(existing, "prof_1", null, "prof_1")
        assertEquals("sk-alpha-111111", save.activeApiKey)
        assertEquals(listOf("sk-alpha-111111", "sk-beta-222222"), save.activeApiKeyPool)

        val unified = GatewayModelProfiles.normalizeUnifiedGatewayEndpoint(existing, "prof_1", "", "", "")
        assertEquals("sk-alpha-111111", unified.apiKey)
        assertEquals(listOf("sk-alpha-111111", "sk-beta-222222"), unified.apiKeyPool)
    }
}
