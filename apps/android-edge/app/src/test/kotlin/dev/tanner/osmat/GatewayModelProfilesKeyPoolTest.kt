package dev.tanner.osmat

import dev.tanner.osmat.security.GatewayModelProfiles
import dev.tanner.osmat.security.ModelApiKeyPatch
import dev.tanner.osmat.security.ModelProfilePatch
import dev.tanner.osmat.security.StoredModelApiKey
import dev.tanner.osmat.security.StoredModelProfile
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Unit tests for multi-key pool storage, migration, origin-safe merging,
 * public JSON masking, and patch parsing in [GatewayModelProfiles].
 *
 * Author: Tanner
 */
class GatewayModelProfilesKeyPoolTest {
    @Test
    fun migratesLegacySingleKeyIntoPoolAndRoundTripsJson() {
        val legacy = listOf(
            StoredModelProfile(
                id = "prof_legacy",
                name = "OpenAI",
                presetId = "openai",
                baseUrl = "https://api.openai.com/v1",
                apiKey = "sk-legacy-single-9999",
                defaultModelId = "gpt-4o",
            ),
        )
        val (normalized, activeId) = GatewayModelProfiles.normalizeProfiles(
            rawProfiles = legacy,
            activeId = "prof_legacy",
            fallbackBaseUrl = "",
            fallbackApiKey = "",
            fallbackModel = "",
        )
        assertEquals("prof_legacy", activeId)
        assertEquals(1, normalized.size)
        assertEquals("sk-legacy-single-9999", normalized[0].apiKey)
        assertEquals(1, normalized[0].apiKeys.size)
        assertEquals(GatewayModelProfiles.MIGRATED_API_KEY_ID, normalized[0].apiKeys[0].id)
        assertEquals("sk-legacy-single-9999", normalized[0].apiKeys[0].key)
        assertTrue(normalized[0].apiKeys[0].enabled)

        val encoded = GatewayModelProfiles.encodeStoredProfiles(normalized)
        val decoded = GatewayModelProfiles.decodeStoredProfiles(encoded)
        assertEquals(normalized, decoded)
    }

    @Test
    fun mergesKeyPoolSafelyOnSameOriginAndClearsSecretsOnOriginChange() {
        val existing = listOf(
            StoredModelProfile(
                id = "prof_pool",
                name = "OpenAI",
                presetId = "openai",
                baseUrl = "https://api.openai.com/v1",
                apiKey = "sk-pool-one-1111",
                apiKeys = listOf(
                    StoredModelApiKey(id = "k1", label = "Primary", key = "sk-pool-one-1111", enabled = true),
                    StoredModelApiKey(id = "k2", label = "Backup", key = "sk-pool-two-2222", enabled = true),
                ),
            ),
        )

        // Same-origin patch disabling k1 -> k2 becomes active legacy apiKey; both secrets preserved
        val sameOriginMerged = GatewayModelProfiles.mergeProfilesPatch(
            existing = existing,
            incoming = listOf(
                ModelProfilePatch(
                    id = "prof_pool",
                    baseUrl = "https://api.openai.com/v1",
                    apiKeys = listOf(
                        ModelApiKeyPatch(id = "k1", label = "Primary", enabled = false),
                        ModelApiKeyPatch(id = "k2", label = "Backup", enabled = true),
                    ),
                ),
            ),
        )
        assertEquals(1, sameOriginMerged.size)
        assertEquals("sk-pool-two-2222", sameOriginMerged[0].apiKey)
        assertEquals("sk-pool-one-1111", sameOriginMerged[0].apiKeys[0].key)
        assertFalse(sameOriginMerged[0].apiKeys[0].enabled)
        assertEquals("sk-pool-two-2222", sameOriginMerged[0].apiKeys[1].key)

        // Origin change without explicit keys -> fail-closed, no pooled secret reused
        val changedOrigin = GatewayModelProfiles.mergeProfilesPatch(
            existing = sameOriginMerged,
            incoming = listOf(
                ModelProfilePatch(
                    id = "prof_pool",
                    baseUrl = "https://proxy.example.com/v1",
                    apiKeys = listOf(
                        ModelApiKeyPatch(id = "k1", label = "Primary", enabled = true),
                        ModelApiKeyPatch(id = "k2", label = "Backup", enabled = true),
                    ),
                ),
            ),
        )
        assertEquals("", changedOrigin[0].apiKey)
        assertTrue(changedOrigin[0].apiKeys.all { it.key.isEmpty() })
    }

    @Test
    fun masksPooledKeysInPublicJsonAndParsesPatchesFromJson() {
        val profiles = listOf(
            StoredModelProfile(
                id = "prof_mask",
                name = "OpenAI",
                presetId = "openai",
                baseUrl = "https://api.openai.com/v1",
                apiKey = "sk-secret-alpha-1234",
                apiKeys = listOf(
                    StoredModelApiKey(id = "k1", label = "Primary", key = "sk-secret-alpha-1234", enabled = true),
                    StoredModelApiKey(id = "k2", label = "Empty", key = "", enabled = false),
                ),
            ),
        )
        val pubArray = GatewayModelProfiles.toPublicProfilesJson(profiles) { k ->
            if (k.length <= 8) "****" else "${k.take(3)}...${k.takeLast(4)}"
        }
        val rawStr = pubArray.toString()
        assertFalse("Public JSON must never leak raw pooled secrets", rawStr.contains("sk-secret-alpha-1234"))
        val apiKeysArr = pubArray[0].jsonObject["apiKeys"]?.jsonArray
        assertNotNull(apiKeysArr)
        assertEquals(2, apiKeysArr!!.size)
        assertEquals(true, apiKeysArr[0].jsonObject["hasKey"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(false, apiKeysArr[1].jsonObject["hasKey"]?.jsonPrimitive?.booleanOrNull)

        val patchJson = Json.parseToJsonElement(
            """
            [{
              "id": "prof_mask",
              "apiKeys": [
                {"id": "k1", "label": "Primary", "key": "sk-new-9999", "enabled": true},
                {"id": "k2", "label": "Clear", "clearKey": true, "enabled": false}
              ]
            }]
            """.trimIndent(),
        )
        val patches = GatewayModelProfiles.parsePatchesFromJson(patchJson)
        assertNotNull(patches)
        assertEquals(1, patches!!.size)
        assertEquals(2, patches[0].apiKeys?.size)
        assertEquals("sk-new-9999", patches[0].apiKeys!![0].key)
        assertTrue(patches[0].apiKeys!![1].clearKey)
        assertEquals("Clear", patches[0].apiKeys!![1].label)
        assertEquals(false, patches[0].apiKeys!![1].enabled)
    }
}
